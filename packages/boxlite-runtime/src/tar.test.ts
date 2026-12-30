import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactDeliveryError, writeDeterministicTar, type TarContent, type TarFileInput, type TarLimits } from "./tar";

const roots: string[] = [];
function stagingRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "mf-tar-unit-"));
  roots.push(root);
  return join(root, "staging");
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LIMITS: TarLimits = { maxEntries: 100, maxTotalBytes: 1 << 20, maxPathBytes: 512 };
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function file(path: string, text: string | Uint8Array, source?: () => TarContent): TarFileInput {
  const bytes = typeof text === "string" ? Buffer.from(text) : text;
  return {
    path,
    size: bytes.length,
    sha256: sha(bytes),
    open:
      source ??
      (async () =>
        (async function* () {
          yield bytes;
        })()),
  };
}

/** The same bytes, one per chunk, as a web stream. */
function oneByteStream(content: TarContent): ReadableStream<Uint8Array> {
  const iterator = (content as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  let pending: Uint8Array = new Uint8Array(0);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (pending.length === 0) {
        const next = await iterator.next();
        if (next.done) return controller.close();
        pending = next.value;
      }
      controller.enqueue(pending.subarray(0, 1));
      pending = pending.subarray(1);
    },
  });
}

async function failure(promise: Promise<unknown>): Promise<ArtifactDeliveryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ArtifactDeliveryError);
    return error as ArtifactDeliveryError;
  }
  throw new Error("expected a delivery error");
}

function entriesOf(tar: Buffer): Array<{ name: string; type: string; size: number; mode: string; uid: string; gid: string; mtime: string; pax?: string }> {
  const out: ReturnType<typeof entriesOf> = [];
  let offset = 0;
  let pax: string | undefined;
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const field = (start: number, length: number): string => block.subarray(start, start + length).toString("latin1").replace(/\0.*$/, "");
    const size = Number.parseInt(field(124, 12), 8);
    const type = field(156, 1);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (block[i] as number);
    expect(Number.parseInt(field(148, 8), 8)).toBe(sum);
    expect(field(257, 6)).toBe("ustar");
    const body = tar.subarray(offset + 512, offset + 512 + size).toString("utf8");
    if (type === "x") {
      pax = body;
    } else {
      out.push({ name: field(0, 100), type, size, mode: field(100, 8), uid: field(108, 8), gid: field(116, 8), mtime: field(136, 12), ...(pax === undefined ? {} : { pax }) });
      pax = undefined;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const GOLDEN_FILES = (): TarFileInput[] => [
  file("index.html", "<h1>hi</h1>\n"),
  file("assets/app.js", "console.log(1)\n"),
  file("assets/a-b.css", "x{}\n"),
  file(`${"d".repeat(60)}/${"e".repeat(60)}/ünï.txt`, "long\n"),
  file("empty", ""),
  file("assets/img/logo.svg", "<svg/>"),
];

describe("deterministic tar", () => {
  test("produces the same bytes for the same files, whatever their order or chunking (golden digest)", async () => {
    const root = stagingRoot();
    const first = await writeDeterministicTar({ stagingRoot: root, files: GOLDEN_FILES(), limits: LIMITS });
    const reversed = await writeDeterministicTar({ stagingRoot: root, files: GOLDEN_FILES().reverse(), limits: LIMITS });
    const chunked = await writeDeterministicTar({
      stagingRoot: root,
      limits: LIMITS,
      files: GOLDEN_FILES().map((entry) => ({ ...entry, open: async () => oneByteStream(await entry.open()) })),
    });
    // Pinned: a change here changes artifact delivery bytes and must be deliberate.
    expect(first.sha256).toBe("932ec33b4294638effa2917cc631a1948265c69120b6499dbca7f7722f03c3ed");
    expect(first.bytes).toBe(10752);
    expect(reversed.sha256).toBe(first.sha256);
    expect(chunked.sha256).toBe(first.sha256);
    expect(sha(readFileSync(first.path))).toBe(first.sha256);
    expect(first).toMatchObject({ files: 6, directories: 4 });
  });

  test("is in private staging: 0600 file in a 0700 directory, removed by dispose", async () => {
    const staged = await writeDeterministicTar({ stagingRoot: stagingRoot(), files: [file("a.txt", "a")], limits: LIMITS });
    expect(statSync(staged.path).mode & 0o777).toBe(0o600);
    expect(statSync(staged.directory).mode & 0o777).toBe(0o700);
    await staged.dispose();
    expect(() => statSync(staged.directory)).toThrow();
  });

  test("fixes owner, modes and mtime, sorts by path bytes and emits parents before children", async () => {
    const staged = await writeDeterministicTar({ stagingRoot: stagingRoot(), files: GOLDEN_FILES(), limits: LIMITS });
    const entries = entriesOf(readFileSync(staged.path));
    expect(entries.map((entry) => entry.name.slice(0, 20))).toEqual([
      "assets/",
      "assets/a-b.css",
      "assets/app.js",
      "assets/img/",
      "assets/img/logo.svg",
      "dddddddddddddddddddd",
      "dddddddddddddddddddd",
      "dddddddddddddddddddd",
      "empty",
      "index.html",
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({ uid: "0000000", gid: "0000000", mtime: "00000000000" });
      if (entry.type === "5") expect(entry).toMatchObject({ mode: "0000755", size: 0 });
      else expect(entry).toMatchObject({ type: "0", mode: "0000644" });
    }
    expect(entries.filter((entry) => entry.type === "5")).toHaveLength(4);
  });

  test("gives only a file marked executable mode 0755, also behind a PAX header; the host staging stays 0600", async () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/server`;
    const root = stagingRoot();
    const marked = await writeDeterministicTar({
      stagingRoot: root,
      files: [{ ...file("server", "elf"), executable: true }, { ...file(long, "elf too"), executable: true }, file("server.txt", "x"), { ...file("z", "z"), executable: false }],
      limits: LIMITS,
    });
    const modes = Object.fromEntries(entriesOf(readFileSync(marked.path)).map((entry) => [entry.name, Number.parseInt(entry.mode, 8)]));
    expect(modes.server).toBe(0o755);
    expect(modes[long.slice(0, 100)]).toBe(0o755);
    expect(modes["server.txt"]).toBe(0o644);
    expect(modes.z).toBe(0o644);
    expect(statSync(marked.path).mode & 0o777).toBe(0o600);

    const out = join(root, "..", "unpacked");
    expect(Bun.spawnSync(["mkdir", "-p", out]).exitCode).toBe(0);
    expect(Bun.spawnSync(["sh", "-c", 'umask 022; exec tar -xf "$1" -C "$2" --no-same-owner --no-same-permissions', "sh", marked.path, out]).exitCode).toBe(0);
    expect(statSync(join(out, "server")).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, long)).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, "server.txt")).mode & 0o777).toBe(0o644);
  });

  test("uses PAX extended headers for paths over 100 bytes, and real tar reads them back", async () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/ünï.txt`;
    const staged = await writeDeterministicTar({
      stagingRoot: stagingRoot(),
      files: [file(long, "long\n"), file("short.txt", "s"), file(`${"x".repeat(100)}`, "exactly one hundred bytes: no PAX")],
      limits: LIMITS,
    });
    const entries = entriesOf(readFileSync(staged.path));
    const withPax = entries.filter((entry) => entry.pax !== undefined);
    // The file and its one over-long directory (122 bytes) get a PAX header each; "d…/" (61 bytes) and the
    // 100-byte name do not.
    expect(withPax.map((entry) => entry.pax)).toEqual([
      expect.stringMatching(/^\d+ path=d{60}\/e{60}\/\n$/),
      expect.stringContaining(`path=${long}\n`),
    ]);
    // The PAX record length counts itself.
    for (const entry of withPax) expect(Number.parseInt((entry.pax as string).split(" ")[0] as string, 10)).toBe(Buffer.byteLength(entry.pax as string));
    expect(entries.find((entry) => entry.name === "x".repeat(100))?.pax).toBeUndefined();
    const listing = Bun.spawnSync(["tar", "-tf", staged.path]);
    expect(listing.exitCode).toBe(0);
    expect(listing.stdout.toString().split("\n")).toContain(long);
  });

  test("a 2,000-file tar unpacks byte for byte with the real tar and the extraction flags", async () => {
    const files: TarFileInput[] = [];
    for (let i = 0; i < 2000; i += 1) files.push(file(`site/d${i % 17}/s${i % 5}/file-${i}.txt`, `content of ${i}\n`.repeat(i % 7)));
    const staged = await writeDeterministicTar({
      stagingRoot: stagingRoot(),
      files,
      limits: { maxEntries: 5000, maxTotalBytes: 1 << 24, maxPathBytes: 512 },
    });
    const target = mkdtempSync(join(tmpdir(), "mf-tar-extract-"));
    roots.push(target);
    const run = Bun.spawnSync(["tar", "-xf", staged.path, "-C", target, "--no-same-owner", "--no-same-permissions"]);
    expect(run.exitCode).toBe(0);
    let seen = 0;
    for (const entry of files) {
      const extracted = readFileSync(join(target, entry.path));
      expect(extracted.length).toBe(entry.size);
      expect(sha(extracted)).toBe(entry.sha256);
      seen += 1;
    }
    expect(seen).toBe(2000);
    expect(readdirSync(join(target, "site"))).toHaveLength(17);
  });

  test("does not trust the list: a stream that differs from the declared size or digest is rejected", async () => {
    const root = stagingRoot();
    const declared = Buffer.from("declared");
    const base = { path: "a.txt", size: declared.length, sha256: sha(declared) };
    const stream = (text: string) => async () =>
      (async function* () {
        yield Buffer.from(text);
      })();
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [{ ...base, open: stream("declareD") }] }))).code).toBe("content_mismatch");
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [{ ...base, open: stream("declared and more") }] }))).code).toBe("content_mismatch");
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [{ ...base, open: stream("decl") }] }))).code).toBe("content_mismatch");
    // An endless source is cut off at the declared size, not buffered.
    let pulled = 0;
    const endless = async () =>
      (async function* () {
        for (;;) {
          pulled += 1;
          yield Buffer.alloc(1024);
        }
      })();
    const error = await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [{ path: "z", size: 10, sha256: "0".repeat(64), open: endless }] }));
    expect(error.code).toBe("content_mismatch");
    expect(pulled).toBe(1);
    expect(error.index).toBe(0);
    expect(readdirSync(root)).toEqual([]); // nothing left in staging after a failure
  });

  test("a source that fails to open or breaks mid-stream is source_unavailable and leaves nothing behind", async () => {
    const root = stagingRoot();
    const bytes = Buffer.from("abc");
    const opening = { path: "a", size: 3, sha256: sha(bytes), open: async (): Promise<TarContent> => { throw new Error("blob store down"); } };
    const breaking = {
      path: "a",
      size: 3,
      sha256: sha(bytes),
      open: async () =>
        (async function* () {
          yield bytes.subarray(0, 1);
          throw new Error("connection reset");
        })(),
    };
    for (const entry of [opening, breaking]) {
      const error = await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [file("ok", "ok"), entry] }));
      expect(error.code).toBe("source_unavailable");
      expect(error.message).not.toContain("blob store");
      expect(error.cause).toBeInstanceOf(Error);
    }
    expect(readdirSync(root)).toEqual([]);
  });

  test("enforces the bounds before reading anything", async () => {
    const root = stagingRoot();
    let opened = 0;
    const counting = (path: string, size: number): TarFileInput => ({
      path,
      size,
      sha256: "0".repeat(64),
      open: async () => {
        opened += 1;
        return (async function* () {})();
      },
    });
    const code = async (files: TarFileInput[], limits: TarLimits = LIMITS): Promise<string> =>
      (await failure(writeDeterministicTar({ stagingRoot: root, files, limits }))).code;
    expect(await code([counting("a", 1), counting("b", 1), counting("c", 1)], { ...LIMITS, maxEntries: 2 })).toBe("too_many_entries");
    expect(await code([counting("a", 600), counting("b", 600)], { ...LIMITS, maxTotalBytes: 1000 })).toBe("too_large");
    expect(await code([counting("a", 1001)], { ...LIMITS, maxTotalBytes: 1000 })).toBe("too_large");
    expect(await code([counting("a".repeat(65), 1)], { ...LIMITS, maxPathBytes: 64 })).toBe("path_too_long");
    expect(await code([counting("é".repeat(40), 1)], { ...LIMITS, maxPathBytes: 64 })).toBe("path_too_long"); // 80 bytes
    expect(await code([counting("a".repeat(300), 1)])).toBe("path_too_long"); // a 255-byte segment limit also holds
    // Directories count against maxEntries too: one file, four implied directories.
    expect(await code([counting("a/b/c/d/e", 1)], { ...LIMITS, maxEntries: 2 })).toBe("too_many_entries");
    expect(await code([])).toBe("invalid_input");
    expect(await code([counting("a", 1)], { ...LIMITS, maxEntries: 0 })).toBe("invalid_input");
    expect(opened).toBe(0);
    expect(existsSync(root)).toBe(false); // rejected before any staging directory was created
  });

  test("applies the artifact path rules and never echoes a path", async () => {
    const root = stagingRoot();
    const bad = ["../evil", "/abs", "a/../b", "a//b", "a/./b", "a\\b", "a/", "", ".", "a/%2e%2e/b", "nul\0byte", "line\nbreak", "é.txt"];
    for (const path of bad) {
      const error = await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [file("ok", "o"), file(path, "x")] }));
      expect(error.code).toBe("invalid_path");
      expect(error.index).toBe(1);
      if (path !== "") expect(error.message).not.toContain(path);
    }
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [file("a", "1"), file("a", "1")] }))).code).toBe("duplicate_path");
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [file("a", "1"), file("a/b", "1")] }))).code).toBe("path_conflict");
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [{ path: "a", size: -1, sha256: "0".repeat(64), open: async () => (async function* () {})() }] }))).code).toBe("invalid_input");
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [{ path: "a", size: 1, sha256: "ABC", open: async () => (async function* () {})() }] }))).code).toBe("invalid_input");
  });

  test("an aborted signal cancels delivery and removes staging", async () => {
    const root = stagingRoot();
    const controller = new AbortController();
    const slow: TarFileInput = {
      path: "slow",
      size: 4,
      sha256: sha(Buffer.from("slow")),
      open: async () =>
        (async function* () {
          controller.abort();
          yield Buffer.from("slow");
        })(),
    };
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [slow], signal: controller.signal }))).code).toBe("cancelled");
    expect(readdirSync(root)).toEqual([]);
    expect((await failure(writeDeterministicTar({ stagingRoot: root, limits: LIMITS, files: [file("a", "a")], signal: controller.signal }))).code).toBe("cancelled");
  });

  test("a source that reuses one buffer for every chunk still yields the right bytes", async () => {
    const payload = Buffer.alloc(300_000);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
    const reused = Buffer.alloc(1000);
    const staged = await writeDeterministicTar({
      stagingRoot: stagingRoot(),
      limits: LIMITS,
      files: [
        {
          path: "big.bin",
          size: payload.length,
          sha256: sha(payload),
          open: async () =>
            (async function* () {
              for (let at = 0; at < payload.length; at += reused.length) {
                const part = payload.subarray(at, at + reused.length);
                reused.set(part);
                yield reused.subarray(0, part.length);
              }
            })(),
        },
      ],
    });
    const extracted = mkdtempSync(join(tmpdir(), "mf-tar-extract-"));
    roots.push(extracted);
    expect(Bun.spawnSync(["tar", "-xf", staged.path, "-C", extracted]).exitCode).toBe(0);
    expect(sha(readFileSync(join(extracted, "big.bin")))).toBe(sha(payload));
  });
});
