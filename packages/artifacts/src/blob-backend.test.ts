import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BlobBackendError, S3BlobBackend } from "./blob-backend";
import { startFakeS3, type FakeS3 } from "./fake-s3";

const SECRET = "s3cr3t-s3cr3t-s3cr3t-value";
const KEY_ID = "AKIATESTKEYID123456";
let fake: FakeS3;

const backend = (overrides: Partial<ConstructorParameters<typeof S3BlobBackend>[0]> = {}) =>
  new S3BlobBackend({
    endpoint: fake.endpoint,
    bucket: fake.bucket,
    region: "auto",
    accessKeyId: KEY_ID,
    secretAccessKey: SECRET,
    retryDelayMs: () => 1,
    ...overrides,
  });
const body = (text: string) => new Blob([new TextEncoder().encode(text)]);
const kindOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BlobBackendError) return error.kind;
    throw error;
  }
  return "no error";
};

beforeEach(() => {
  fake = startFakeS3({ bucket: "artifacts", accessKeyId: KEY_ID, secretAccessKey: SECRET });
});
afterEach(async () => {
  await fake.stop();
});

describe("S3BlobBackend", () => {
  test("puts, heads and gets an object", async () => {
    const s3 = backend();
    expect(await s3.putIfAbsent("blobs/sha256/aa", body("hello"))).toBe("created");
    const meta = await s3.head("blobs/sha256/aa");
    expect(meta?.size).toBe(5);
    expect(meta?.etag).toMatch(/^[0-9a-f]{32}$/);
    const result = await s3.get("blobs/sha256/aa");
    expect(result.size).toBe(5);
    expect(await new Response(result.stream).text()).toBe("hello");
  });

  test("never overwrites: a second put reports `exists` and keeps the first bytes", async () => {
    const s3 = backend();
    await s3.putIfAbsent("blobs/sha256/bb", body("first"));
    expect(await s3.putIfAbsent("blobs/sha256/bb", body("second"))).toBe("exists");
    expect(await new Response((await s3.get("blobs/sha256/bb")).stream).text()).toBe("first");
  });

  test("a missing object is undefined for head and `not-found` for get", async () => {
    const s3 = backend();
    expect(await s3.head("blobs/sha256/none")).toBeUndefined();
    expect(await kindOf(s3.get("blobs/sha256/none"))).toBe("not-found");
  });

  test("wrong credentials are `denied`, never retried, and the error leaks nothing", async () => {
    for (const bad of [backend({ secretAccessKey: "another-secret-value" }), backend({ accessKeyId: "AKIAOTHERKEY0000000" })]) {
      let caught: unknown;
      try {
        await bad.head("blobs/sha256/aa");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BlobBackendError);
      expect((caught as BlobBackendError).kind).toBe("denied");
      expect((caught as BlobBackendError).status).toBe(403);
    }
    expect(fake.requests.filter((line) => line.endsWith(" 403")).length).toBe(2);
  });

  test("errors and their serialization never contain credentials, signatures or URLs", async () => {
    const dead = backend({ endpoint: "http://127.0.0.1:1", retries: 0 });
    let text = "";
    try {
      await dead.head("blobs/sha256/aa");
    } catch (error) {
      text = JSON.stringify({ message: (error as Error).message, stack: (error as Error).stack, own: { ...(error as object) } });
      expect((error as BlobBackendError).kind).toBe("unavailable");
      expect((error as Error).cause).toBeUndefined();
    }
    for (const secret of [SECRET, KEY_ID, "X-Amz-Signature", "X-Amz-Credential", "127.0.0.1:1"]) expect(text).not.toContain(secret);
    // The backend object itself exposes nothing either.
    expect(JSON.stringify(backend())).toBe("{}");
    expect(Object.keys(backend())).toEqual([]);
    expect(String(Bun.inspect(backend()))).not.toContain(SECRET);
  });

  test("an unreachable endpoint is `unavailable`", async () => {
    expect(await kindOf(backend({ endpoint: "http://127.0.0.1:1", retries: 0 }).head("k/a"))).toBe("unavailable");
  });

  test("a server that never answers times out as `unavailable` instead of hanging", async () => {
    fake.hangNext(1);
    const started = Date.now();
    expect(await kindOf(backend({ retries: 0 }).head("k/a", { timeoutMs: 300 }))).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a stalled body transfer is cut by the same deadline", async () => {
    fake.put("blobs/sha256/slow", new Uint8Array(1024));
    const s3 = backend({ retries: 0 });
    fake.latencyMs = 800;
    expect(await kindOf(s3.get("blobs/sha256/slow", { timeoutMs: 200 }))).toBe("unavailable");
  });

  test("the caller's abort signal wins and its reason is rethrown", async () => {
    fake.hangNext(1);
    const controller = new AbortController();
    const pending = backend({ retries: 0 }).head("k/a", { signal: controller.signal, timeoutMs: 10_000 });
    setTimeout(() => controller.abort(new Error("stop")), 50);
    await expect(pending).rejects.toThrow("stop");
  });

  test("transient 5xx answers are retried and then succeed; persistent ones surface as `unavailable`", async () => {
    fake.put("blobs/sha256/cc", new TextEncoder().encode("ok"));
    fake.failNext(2, 503);
    expect((await backend().head("blobs/sha256/cc"))?.size).toBe(2);
    fake.failNext(10, 500);
    expect(await kindOf(backend({ retries: 1 }).head("blobs/sha256/cc"))).toBe("unavailable");
  });

  test("keys outside the safe alphabet are refused before any request", async () => {
    const s3 = backend();
    for (const key of ["", "../x", "a//b", "a b", "a?b=c", "/abs", "a/../b", "é"]) {
      await expect(s3.head(key)).rejects.toThrow(TypeError);
    }
    expect(fake.requests).toEqual([]);
  });

  test("probe succeeds against a working bucket and reports `denied` for bad credentials", async () => {
    await backend().probe();
    expect(await kindOf(backend({ secretAccessKey: "wrong-wrong-wrong" }).probe())).toBe("denied");
    // A wrong bucket name is told apart from a missing key.
    expect(await kindOf(backend({ bucket: "no-such-bucket" }).probe())).toBe("failed");
  });
});
