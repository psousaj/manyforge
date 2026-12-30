import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./http";
import {
  ARTIFACT_CONTENT_TYPE,
  ArtifactPrepareError,
  artifactPathProblem,
  prepareArtifact,
  stripCommonRoot,
  uploadArtifact,
} from "./upload";

const file = (path: string, text: string) => ({ path, blob: new Blob([text]) });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function decode(body: Blob) {
  const bytes = new Uint8Array(await body.arrayBuffer());
  const n = new DataView(bytes.buffer).getUint32(0, false);
  const manifest = JSON.parse(new TextDecoder().decode(bytes.slice(4, 4 + n)));
  const rest = new TextDecoder().decode(bytes.slice(4 + n));
  return { manifest, rest, length: bytes.length };
}

describe("prepareArtifact", () => {
  it("gzips a body above 64 MiB and leaves a smaller one as it is", async () => {
    const small = await prepareArtifact([file("a.txt", "abc")]);
    expect(small.contentEncoding).toBeUndefined();
    const size = 64 * 1024 * 1024;
    const large = await prepareArtifact([{ path: "zeros.bin", blob: new Blob([new Uint8Array(size)]) }]);
    expect(large.contentEncoding).toBe("gzip");
    expect(large.contentLength).toBe(large.body.size);
    expect(large.body.size).toBeLessThan(1024 * 1024);
    expect(large.totalBytes).toBe(size);
    const content = await new Response(large.body.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    const headLength = 4 + new DataView(content).getUint32(0, false);
    expect(content.byteLength).toBe(headLength + size);

    const xhr = new FakeXhr();
    void uploadArtifact("prj_1", large, { onUnauthorized: () => undefined, createXhr: () => xhr as unknown as XMLHttpRequest });
    expect(xhr.headers["Content-Encoding"]).toBe("gzip");
  });

  it("frames u32 N | manifest | files sorted by UTF-8 bytes of the path", async () => {
    // "Z" (0x5a) < "a" (0x61) < "é" (0xc3 0xa9): byte order, not locale order.
    const prepared = await prepareArtifact([file("é.txt", "3"), file("a/b.html", "22"), file("Z.css", "1")]);
    const { manifest, rest, length } = await decode(prepared.body);
    expect(manifest).toEqual({
      version: 1,
      entries: [
        { path: "Z.css", size: 1, sha256: sha("1") },
        { path: "a/b.html", size: 2, sha256: sha("22") },
        { path: "é.txt", size: 1, sha256: sha("3") },
      ],
    });
    expect(rest).toBe("1223");
    expect(prepared.contentLength).toBe(length);
    expect(prepared.body.size).toBe(prepared.contentLength);
    expect(prepared.totalBytes).toBe(4);
    expect(prepared.body.type).toBe(ARTIFACT_CONTENT_TYPE);
  });

  it("reports hashing progress", async () => {
    const seen: number[] = [];
    await prepareArtifact([file("a", "1"), file("b", "2")], undefined, (done) => seen.push(done));
    expect(seen).toEqual([1, 2]);
  });

  it.each([
    ["empty selection", [], "empty"],
    ["duplicate path", [file("a", "1"), file("a", "2")], "duplicate-path"],
    ["file and directory with one name", [file("a", "1"), file("a/b", "2")], "path-conflict"],
    ["traversal", [file("../etc/passwd", "x")], "invalid-segment"],
    ["absolute path", [file("/index.html", "x")], "absolute-path"],
    ["backslash", [file("a\\b", "x")], "backslash"],
  ])("refuses %s", async (_name, files, code) => {
    const error = await prepareArtifact(files).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ArtifactPrepareError);
    expect((error as ArtifactPrepareError).code).toBe(code);
  });

  it("allows one large program only in an artifact with a runtime descriptor", async () => {
    const limits = { maxEntries: 5, maxTotalBytes: 1000, maxFileBytes: 4, maxPathBytes: 100, maxDynamicFileBytes: 10 };
    await expect(prepareArtifact([file("server", "1234567890")], limits)).rejects.toMatchObject({ code: "file-too-large" });
    const dynamic = [file("server", "1234567890"), file(".manyforge/runtime.json", "{}")];
    expect((await prepareArtifact(dynamic, limits)).totalBytes).toBe(12);
    await expect(prepareArtifact([file("server", "12345678901"), dynamic[1]!], limits)).rejects.toMatchObject({ code: "file-too-large" });
  });

  it("enforces the admission limits", async () => {
    const limits = { maxEntries: 2, maxTotalBytes: 3, maxFileBytes: 2, maxPathBytes: 4 };
    await expect(prepareArtifact([file("a", "1"), file("b", "1"), file("c", "1")], limits)).rejects.toMatchObject({ code: "too-many-entries" });
    await expect(prepareArtifact([file("a", "123")], limits)).rejects.toMatchObject({ code: "file-too-large" });
    await expect(prepareArtifact([file("a", "12"), file("b", "12")], limits)).rejects.toMatchObject({ code: "total-too-large" });
    await expect(prepareArtifact([file("abcde", "1")], limits)).rejects.toMatchObject({ code: "path-too-long" });
  });
});

describe("paths", () => {
  it("accepts dot-files and the runtime descriptor", () => {
    expect(artifactPathProblem(".manyforge/runtime.json", 512)).toBeNull();
    expect(artifactPathProblem("_astro/a.b.js", 512)).toBeNull();
  });

  it("refuses control characters, empty and dot segments and non-NFC text", () => {
    expect(artifactPathProblem("a\u0001", 512)).toBe("control-character");
    expect(artifactPathProblem("a//b", 512)).toBe("invalid-segment");
    expect(artifactPathProblem("./a", 512)).toBe("invalid-segment");
    expect(artifactPathProblem("é", 512)).toBe("not-nfc");
  });

  it("strips the folder a directory picker adds, only when every file shares it", () => {
    expect(stripCommonRoot(["dist/index.html", "dist/_astro/a.js"])).toEqual(["index.html", "_astro/a.js"]);
    expect(stripCommonRoot(["dist/index.html", "other/a.js"])).toEqual(["dist/index.html", "other/a.js"]);
    expect(stripCommonRoot(["index.html", "dist/a.js"])).toEqual(["index.html", "dist/a.js"]);
  });
});

/** A minimal XMLHttpRequest double that records what is sent and answers on demand. */
class FakeXhr {
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 0;
  responseText = "";
  responseType = "";
  withCredentials = false;
  responseHeaders: Record<string, string> = {};
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader(name: string) {
    return this.responseHeaders[name] ?? null;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.onabort?.();
  }
  respond(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.responseHeaders = headers;
    this.onload?.();
  }
}

describe("uploadArtifact", () => {
  async function start() {
    const xhr = new FakeXhr();
    const onUnauthorized = vi.fn();
    const onProgress = vi.fn();
    const prepared = await prepareArtifact([file("index.html", "<h1>oi</h1>")]);
    const promise = uploadArtifact("prj_1", prepared, { onUnauthorized, onProgress, createXhr: () => xhr as unknown as XMLHttpRequest });
    return { xhr, promise, onUnauthorized, onProgress, prepared };
  }

  it("posts the body with the artifact content type and the dashboard header", async () => {
    const { xhr, promise, onProgress, prepared } = await start();
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/v1/projects/prj_1/artifacts");
    expect(xhr.headers["Content-Type"]).toBe(ARTIFACT_CONTENT_TYPE);
    expect(xhr.headers["X-ManyForge-Dashboard"]).toBe("1");
    expect(xhr.body).toBe(prepared.body);
    xhr.upload.onprogress?.({ loaded: 10, total: prepared.contentLength, lengthComputable: true });
    expect(onProgress).toHaveBeenCalledWith(10, prepared.contentLength);
    const d = "d".repeat(64);
    xhr.respond(201, { digest: d, created: true, fileCount: 1, totalBytes: 11, runtime: null, extra: 1 });
    await expect(promise).resolves.toEqual({ digest: d, created: true, fileCount: 1, totalBytes: 11, runtime: null });
  });

  it("a 401 calls the session handler", async () => {
    const { xhr, promise, onUnauthorized } = await start();
    xhr.respond(401, { error: { code: "unauthorized", message: "authentication required" } });
    await expect(promise).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("maps API errors and Retry-After", async () => {
    const { xhr, promise, onUnauthorized } = await start();
    xhr.respond(429, { error: { code: "too_many_uploads", message: "too many uploads" } }, { "Retry-After": "5" });
    const error = (await promise.catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("too_many_uploads");
    expect(error.retryAfterSeconds).toBe(5);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("a malformed success is invalid_response; a network failure is network_error", async () => {
    const a = await start();
    a.xhr.respond(201, { digest: "nope" });
    await expect(a.promise).rejects.toMatchObject({ code: "invalid_response" });
    const b = await start();
    b.xhr.onerror?.();
    await expect(b.promise).rejects.toMatchObject({ code: "network_error" });
  });
});
