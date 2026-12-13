import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError } from "@manyforge/sandbox";
import { ArtifactDeliveryError, type TarFileInput, type TarLimits } from "./tar";
import { FakeBoxliteError } from "./testing/fake-sdk";
import { LIMITS, harness, spec, type Harness } from "./testing/harness";

const harnesses: Harness[] = [];
const scratch: string[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function make(): Harness {
  const h = harness();
  harnesses.push(h);
  return h;
}

const TAR_LIMITS: TarLimits = { maxEntries: 5000, maxTotalBytes: 1 << 24, maxPathBytes: 512 };
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function file(path: string, text: string): TarFileInput {
  const bytes = Buffer.from(text);
  return {
    path,
    size: bytes.length,
    sha256: sha(bytes),
    open: async () =>
      (async function* () {
        yield bytes;
      })(),
  };
}

const FILES = (): TarFileInput[] => [file("index.html", "<h1>hi</h1>\n"), file("assets/app.js", "console.log(1)\n")];

async function started(h: Harness, overrides: Parameters<Harness["open"]>[0] = {}) {
  const runtime = await h.open(overrides);
  const created = await runtime.create(spec());
  await runtime.start(created.id);
  const box = [...h.fake.boxes.values()][0]!;
  return { runtime, id: created.id, box };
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

const stagingEntries = (h: Harness): string[] => (existsSync(join(h.stateDir, "staging")) ? readdirSync(join(h.stateDir, "staging")) : []);

describe("deliverArtifact", () => {
  test("writes a verified tar, copies it in with its digest, unpacks it with the pinned flags and cleans up", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    const seenInGuest: Buffer[] = [];
    h.fake.execHandler = (argv) => {
      if (argv[0] === "tar") seenInGuest.push(Buffer.from(box.guestFiles.get(argv[2] as string) as Buffer)); // the tar as the guest sees it
      return { exitCode: 0 };
    };
    const result = await runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS });

    const guestTar = box.execs[1]!.argv[2] as string;
    expect(guestTar).toMatch(/^\/var\/tmp\/manyforge-artifact-[0-9a-f]{16}\.tar$/);
    expect(box.execs.map((exec) => exec.argv)).toEqual([
      ["mkdir", "-p", "/app"],
      ["tar", "-xf", guestTar, "-C", "/app", "--no-same-owner", "--no-same-permissions"],
      ["rm", "-f", guestTar],
    ]);
    // The bytes the guest received are the tar whose digest was verified by copyIn.
    expect(sha(seenInGuest[0]!)).toBe(result.tarSha256);
    expect(result).toEqual({ files: 2, directories: 1, tarBytes: seenInGuest[0]!.length, tarSha256: result.tarSha256, targetDir: "/app", guestTarballRemoved: true });
    // Real tar reads what was delivered.
    const dir = mkdtempSync(join(tmpdir(), "mf-deliver-"));
    scratch.push(dir);
    const tarPath = join(dir, "delivered.tar");
    writeFileSync(tarPath, seenInGuest[0]!);
    expect(Bun.spawnSync(["tar", "-tf", tarPath]).stdout.toString().trim().split("\n")).toEqual(["assets/", "assets/app.js", "index.html"]);
    // Nothing is left on the host, and the guest side was bounded.
    expect(stagingEntries(h)).toEqual([]);
    expect(box.execs.every((exec) => exec.timeoutSecs !== null)).toBe(true);
    expect(box.execs[1]!.timeoutSecs).toBe(65); // extractTimeoutMs 60 000 + the adapter's backstop
  });

  test("honours targetDir, guestStagingDir and extractTimeoutMs", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    await runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, targetDir: "/srv/site", guestStagingDir: "/workspace", extractTimeoutMs: 5000 });
    expect(box.execs[0]!.argv).toEqual(["mkdir", "-p", "/srv/site"]);
    expect(box.execs[1]!.argv[2]).toMatch(/^\/workspace\/manyforge-artifact-[0-9a-f]{16}\.tar$/);
    expect(box.execs[1]!.argv.slice(3, 5)).toEqual(["-C", "/srv/site"]);
    expect(box.execs[1]!.timeoutSecs).toBe(10);
  });

  test("an extraction failure is typed, hides guest output from the error, reports it to the operator and still cleans up", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    h.fake.execHandler = (argv) => (argv[0] === "tar" ? { exitCode: 2, stderr: ["tar: /srv/tenant-secret-path: Cannot open\n"] } : { exitCode: 0 });
    const error = await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS }));
    expect(error.code).toBe("extract_failed");
    expect(error.message).not.toContain("tenant-secret-path");
    expect(h.diagnostics.some((line) => line.includes("exited with 2") && line.includes("tenant-secret-path"))).toBe(true);
    expect(box.execs.at(-1)!.argv.slice(0, 2)).toEqual(["rm", "-f"]);
    expect(stagingEntries(h)).toEqual([]);
  });

  test("a failing mkdir is an extraction failure and tar is not run", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    h.fake.execHandler = (argv) => (argv[0] === "mkdir" ? { exitCode: 1 } : { exitCode: 0 });
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS }))).code).toBe("extract_failed");
    expect(box.execs.map((exec) => exec.argv[0])).toEqual(["mkdir", "rm"]);
  });

  test("a hanging unpack times out as extract_timeout, kills the guest process and still removes the tarball", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    h.fake.execHandler = (argv) => (argv[0] === "tar" ? { hang: true } : { exitCode: 0 });
    const error = await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, extractTimeoutMs: 100 }));
    expect(error.code).toBe("extract_timeout");
    expect((error.cause as SandboxError).code).toBe("timeout");
    expect(box.execs.at(-1)!.argv[0]).toBe("rm");
    expect(stagingEntries(h)).toEqual([]);
  });

  test("cancellation before and during delivery is typed", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    const before = new AbortController();
    before.abort();
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, signal: before.signal }))).code).toBe("cancelled");
    expect(box.execs).toEqual([]);

    const during = new AbortController();
    h.fake.execHandler = (argv) => {
      if (argv[0] === "tar") queueMicrotask(() => during.abort());
      return argv[0] === "tar" ? { hang: true } : { exitCode: 0 };
    };
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, signal: during.signal }))).code).toBe("cancelled");
    expect(box.execs.at(-1)!.argv[0]).toBe("rm");
    expect(stagingEntries(h)).toEqual([]);
  });

  test("a failed copy is copy_failed with the SandboxError as cause; an oversized tar is too_large", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    h.fake.failures.set("copyIn", new FakeBoxliteError("internal", "disk exploded"));
    const failed = await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS }));
    expect(failed.code).toBe("copy_failed");
    expect(failed.cause).toBeInstanceOf(SandboxError);
    expect(failed.message).not.toContain("exploded");
    expect(stagingEntries(h)).toEqual([]);
    expect(box.execs.at(-1)!.argv[0]).toBe("rm"); // a partial tarball is not left behind

    const small = make();
    const tiny = await started(small, { limits: { ...LIMITS, maxTransferBytes: 2048 } });
    const big = file("big.bin", "x".repeat(4000));
    expect((await failure(tiny.runtime.deliverArtifact(tiny.id, [big], { limits: TAR_LIMITS }))).code).toBe("too_large");
  });

  test("an unremovable guest tarball is reported to the operator and flagged, not fatal", async () => {
    const h = make();
    const { runtime, id } = await started(h);
    h.fake.execHandler = (argv) => (argv[0] === "rm" ? { exitCode: 1 } : { exitCode: 0 });
    const result = await runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS });
    expect(result.guestTarballRemoved).toBe(false);
    expect(h.diagnostics).toContain("artifact tarball could not be removed from the guest");
  });

  test("list problems fail before anything reaches the guest", async () => {
    const h = make();
    const { runtime, id, box } = await started(h);
    const lying = { ...file("a.txt", "abc"), sha256: "0".repeat(64) };
    expect((await failure(runtime.deliverArtifact(id, [lying], { limits: TAR_LIMITS }))).code).toBe("content_mismatch");
    expect((await failure(runtime.deliverArtifact(id, [file("../x", "1")], { limits: TAR_LIMITS }))).code).toBe("invalid_path");
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: { ...TAR_LIMITS, maxEntries: 1 } }))).code).toBe("too_many_entries");
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, targetDir: "app" }))).code).toBe("invalid_target");
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, targetDir: "/a/../b" }))).code).toBe("invalid_target");
    expect((await failure(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS, guestStagingDir: "tmp" }))).code).toBe("invalid_target");
    expect(box.execs).toEqual([]);
    expect(box.guestFiles.size).toBe(0);
    expect(stagingEntries(h)).toEqual([]);
  });

  test("an unknown or stopped sandbox is a SandboxError and writes no tar", async () => {
    const h = make();
    const runtime = await h.open();
    await expect(runtime.deliverArtifact("sbx_missing", FILES(), { limits: TAR_LIMITS })).rejects.toMatchObject({ detail: { code: "not_found" } });
    const created = await runtime.create(spec());
    await expect(runtime.deliverArtifact(created.id, FILES(), { limits: TAR_LIMITS })).rejects.toMatchObject({ detail: { code: "conflict" } });
    expect(stagingEntries(h)).toEqual([]);
  });

  test("a closed adapter refuses", async () => {
    const h = make();
    const { runtime, id } = await started(h);
    await runtime.close();
    await expect(runtime.deliverArtifact(id, FILES(), { limits: TAR_LIMITS })).rejects.toMatchObject({ detail: { code: "unavailable_runtime" } });
  });
});
