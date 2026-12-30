import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { encodeArtifactUpload } from "@manyforge/artifacts";
import { ToolInputError } from "@manyforge/mcp-tools";
import { authorizedClient } from "./mcp-test-support";
import { decodeStrictBase64, prepareStagingRoot, UploadStaging } from "./mcp-uploads";
import { createProject, siteHost, setup, testMcpConfig, type Env, setupObjectStore } from "./test-support";

const MINUTE = 60_000;

let env: Env;
let mcp: Awaited<ReturnType<typeof testMcpConfig>>;
beforeEach(async () => {
  mcp = await testMcpConfig();
  env = await setup({ mcp });
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  expect(env.server.internalCredentials.size).toBe(0);
  await env.cleanup();
});

const b64 = (data: string | Uint8Array) => Buffer.from(data).toString("base64");
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

type Reply = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as unknown as Reply;
const errorOf = (reply: Reply) => {
  expect(reply.isError).toBe(true);
  return JSON.parse(reply.content[0]?.text as string).error;
};
const ok = (reply: Reply) => {
  if (reply.isError) throw new Error(`tool failed: ${reply.content[0]?.text}`);
  return reply.structuredContent;
};

async function admin() {
  const session = await authorizedClient(env);
  const project = ok(await call(session.client, "create_project", {}));
  return { ...session, projectId: project.projectId as string };
}

async function begin(client: Client, projectId: string) {
  return ok(await call(client, "begin_upload", { project_id: projectId })).uploadId as string;
}
const put = (client: Client, uploadId: string, files: Record<string, unknown>[]) => call(client, "put_files", { upload_id: uploadId, files });
const stagedNames = async () => (await readdir(env.stagingRoot).catch(() => [])).sort();

const SITE = {
  "index.html": "<h1>remote upload</h1>",
  "_astro/app.css": "body{color:#123}".repeat(40),
  "assets/logo.svg": "<svg/>",
  "empty.txt": "",
};

describe("the whole flow: stage, commit, preview, publish, serve", () => {
  test("uploads a small site in chunks, previews it, publishes it and serves it", async () => {
    const { client, projectId } = await admin();
    const started = ok(await call(client, "begin_upload", { project_id: projectId }));
    expect(started.uploadId).toMatch(/^mfu_[A-Za-z0-9_-]{22}$/);
    expect(started.projectId).toBe(projectId);
    expect(started.expiresAt).toBe(new Date(env.clock.now + 60 * MINUTE).toISOString());
    expect(started.limits).toMatchObject({ maxFiles: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200, maxBytesPerCall: 2 * 1024 * 1024, maxFilesPerCall: 50 });
    const id = started.uploadId as string;

    // a whole file with size and sha256
    const first = ok(await put(client, id, [{ path: "index.html", offset: 0, data_base64: b64(SITE["index.html"]), size: SITE["index.html"].length, sha256: sha(SITE["index.html"]) }]));
    expect(first.files).toEqual([{ path: "index.html", received: SITE["index.html"].length, complete: true }]);
    // a file in three chunks, the last one marked, no size and no digest given
    const css = Buffer.from(SITE["_astro/app.css"]);
    const cut = [0, 200, 450, css.length];
    for (let i = 0; i < 3; i++) {
      const reply = ok(await put(client, id, [{ path: "_astro/app.css", offset: cut[i], data_base64: b64(css.subarray(cut[i], cut[i + 1])), ...(i === 2 ? { last: true } : {}) }]));
      expect(reply.files[0]).toEqual({ path: "_astro/app.css", received: cut[i + 1], complete: i === 2 });
    }
    // two more files in one call, one of them empty
    const both = ok(
      await put(client, id, [
        { path: "assets/logo.svg", offset: 0, data_base64: b64(SITE["assets/logo.svg"]), size: SITE["assets/logo.svg"].length },
        { path: "empty.txt", offset: 0, data_base64: "", size: 0 },
      ]),
    );
    expect(both).toMatchObject({ fileCount: 4, totalReceived: SITE["index.html"].length + css.length + SITE["assets/logo.svg"].length });
    expect(both.files.every((file: { complete: boolean }) => file.complete)).toBe(true);

    const done = ok(await call(client, "finish_upload", { upload_id: id }));
    const expected = encodeArtifactUpload(SITE).digest;
    expect(done).toMatchObject({ uploadId: id, status: "committed", projectId, digest: expected, created: true, fileCount: 4 });
    expect(done.totalBytes).toBe(both.totalReceived);
    expect(await stagedNames()).toEqual([]); // the staged copies are gone once committed

    // finish again: the same result, nothing re-uploaded
    expect(ok(await call(client, "finish_upload", { upload_id: id }))).toEqual(done);

    // preview it and fetch the preview with the access URL
    const preview = ok(await call(client, "create_preview", { project_id: projectId, digest: done.digest, ttl_seconds: 600 }));
    const accessUrl = new URL(preview.accessUrl);
    const exchange = await env.server.fetch(new Request(`http://${accessUrl.host}${accessUrl.pathname}${accessUrl.search}`));
    expect(exchange.status).toBe(303);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    const viaPreview = await env.server.fetch(new Request(`http://${accessUrl.host}/`, { headers: { cookie } }));
    expect(await viaPreview.text()).toBe(SITE["index.html"]);
    const css2 = await env.server.fetch(new Request(`http://${accessUrl.host}/_astro/app.css`, { headers: { cookie } }));
    expect(await css2.text()).toBe(SITE["_astro/app.css"]);

    // publish the approved digest and fetch the production site
    const published = ok(await call(client, "publish", { project_id: projectId, digest: done.digest, expected_current_digest: null }));
    expect(published).toMatchObject({ digest: done.digest, seq: 1, changed: true });
    const live = await env.server.fetch(new Request(`http://${siteHost(projectId)}/`));
    expect(live.status).toBe(200);
    expect(await live.text()).toBe(SITE["index.html"]);
    expect((await env.server.fetch(new Request(`http://${siteHost(projectId)}/assets/logo.svg`))).status).toBe(200);
    expect(ok(await call(client, "get_releases", { project_id: projectId })).current).toMatchObject({ digest: done.digest, seq: 1 });

    // the same files again are the same artifact
    const again = await begin(client, projectId);
    for (const [path, content] of Object.entries(SITE)) ok(await put(client, again, [{ path, offset: 0, data_base64: b64(content), size: content.length }]));
    expect(ok(await call(client, "finish_upload", { upload_id: again }))).toMatchObject({ digest: done.digest, created: false });
  });

  test("tools agree with the REST path: the artifact is the one the SDK would have uploaded", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const files = { "a/b/c.txt": "deep", "z.txt": "last", "B.txt": "case" };
    for (const [path, content] of Object.entries(files)) ok(await put(client, id, [{ path, offset: 0, data_base64: b64(content), sha256: sha(content), last: true }]));
    expect(ok(await call(client, "finish_upload", { upload_id: id })).digest).toBe(encodeArtifactUpload(files).digest);
  });
});

describe("what touches the disk", () => {
  test("staged files are named by index inside 0700 directories with 0600 permissions; tenant paths never appear", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "very/secret-looking/name.html", offset: 0, data_base64: b64("one") }]));
    ok(await put(client, id, [{ path: "other.txt", offset: 0, data_base64: b64("two") }]));
    expect(await stagedNames()).toEqual([id]);
    expect((await readdir(join(env.stagingRoot, id))).sort()).toEqual(["0", "1"]);
    expect((await stat(env.stagingRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(join(env.stagingRoot, id))).mode & 0o777).toBe(0o700);
    expect((await stat(join(env.stagingRoot, id, "0"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(env.stagingRoot, id, "1"))).mode & 0o777).toBe(0o600);
    expect(await Bun.file(join(env.stagingRoot, id, "0")).text()).toBe("one");
    ok(await call(client, "abort_upload", { upload_id: id }));
    expect(await stagedNames()).toEqual([]);
  });

  test("prepareStagingRoot empties leftovers from a previous run and recreates the root with mode 0700", async () => {
    await mkdir(join(env.stagingRoot, "mfu_leftover"), { recursive: true });
    await writeFile(join(env.stagingRoot, "mfu_leftover", "0"), "stale");
    await prepareStagingRoot(env.stagingRoot);
    expect(await readdir(env.stagingRoot)).toEqual([]);
    expect((await stat(env.stagingRoot)).mode & 0o777).toBe(0o700);
  });

  test("no tool output or error ever shows a staging path", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const replies = [
      await put(client, id, [{ path: "a.txt", offset: 5, data_base64: b64("x") }]),
      await put(client, id, [{ path: "../a.txt", offset: 0, data_base64: b64("x") }]),
      await call(client, "finish_upload", { upload_id: id }),
      await call(client, "abort_upload", { upload_id: id }),
    ];
    expect(JSON.stringify(replies)).not.toContain(env.stagingRoot);
    expect(JSON.stringify(replies)).not.toContain(env.workDir);
  });
});

describe("path validation", () => {
  test.each([
    ["traversal", "../x.html"],
    ["inner traversal", "a/../../x"],
    ["absolute", "/etc/passwd"],
    ["trailing slash", "dir/"],
    ["empty segment", "a//b"],
    ["dot segment", "./a"],
    ["backslash", "a\\b"],
    ["percent encoding", "a%2fb"],
    ["control character", "a\nb"],
    ["NUL", "a\u0000b"],
    ["non-NFC", "é.html"],
    ["lone surrogate", "a\uD800b"],
    ["too long", "a".repeat(201)],
  ])("refuses a %s path and writes nothing", async (_name, path) => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const error = errorOf(await put(client, id, [{ path, offset: 0, data_base64: b64("x") }]));
    expect(error).toMatchObject({ kind: "tool", code: "invalid_path" });
    expect(await readdir(join(env.stagingRoot, id))).toEqual([]);
  });

  test("a file cannot sit where a directory is, or the other way round", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "a/b.txt", offset: 0, data_base64: b64("x") }]));
    expect(errorOf(await put(client, id, [{ path: "a", offset: 0, data_base64: b64("x") }])).code).toBe("path_conflict");
    ok(await put(client, id, [{ path: "c", offset: 0, data_base64: b64("x") }]));
    expect(errorOf(await put(client, id, [{ path: "c/d.txt", offset: 0, data_base64: b64("x") }])).code).toBe("path_conflict");
    expect(errorOf(await put(client, id, [{ path: "a/b.txt/e", offset: 0, data_base64: b64("x") }])).code).toBe("path_conflict");
  });

  test("an earlier item of the same call stays applied, and the error says so", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const error = errorOf(
      await put(client, id, [
        { path: "good.txt", offset: 0, data_base64: b64("ok"), last: true },
        { path: "../bad.txt", offset: 0, data_base64: b64("no") },
      ]),
    );
    expect(error.code).toBe("invalid_path");
    expect(error.details.applied).toEqual([{ path: "good.txt", received: 2, complete: true }]);
  });
});

describe("resumable offsets", () => {
  test("a wrong offset reports what was received, so the client can resume", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const data = Buffer.from("0123456789".repeat(10));
    expect(errorOf(await put(client, id, [{ path: "f.bin", offset: 10, data_base64: b64(data.subarray(0, 10)) }]))).toMatchObject({ code: "offset_mismatch", details: { path: "f.bin", received: 0 } });
    ok(await put(client, id, [{ path: "f.bin", offset: 0, data_base64: b64(data.subarray(0, 40)) }]));
    // an interrupted client resends from where it thinks it was: too early, then too late
    expect(errorOf(await put(client, id, [{ path: "f.bin", offset: 0, data_base64: b64(data.subarray(0, 40)) }])).details).toMatchObject({ received: 40 });
    expect(errorOf(await put(client, id, [{ path: "f.bin", offset: 60, data_base64: b64(data.subarray(60, 100)) }])).details).toMatchObject({ received: 40 });
    // and resumes from the reported count
    ok(await put(client, id, [{ path: "f.bin", offset: 40, data_base64: b64(data.subarray(40)), last: true }]));
    const done = ok(await call(client, "finish_upload", { upload_id: id }));
    expect(done.digest).toBe(encodeArtifactUpload({ "f.bin": data }).digest);
  });

  test("a completed file takes no more chunks", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("abc"), last: true }]));
    expect(errorOf(await put(client, id, [{ path: "f.txt", offset: 3, data_base64: b64("d") }]))).toMatchObject({ code: "file_complete", details: { received: 3 } });
  });

  test("two parallel appends at the same offset: exactly one wins and the file stays intact", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("AAAA") }]));
    const results = await Promise.all([
      put(client, id, [{ path: "f.txt", offset: 4, data_base64: b64("BBBB"), last: true }]),
      put(client, id, [{ path: "f.txt", offset: 4, data_base64: b64("CCCC"), last: true }]),
    ]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.filter((r) => r.isError).map((r) => errorOf(r).code)).toEqual(["file_complete"]);
    const winner = results.find((r) => !r.isError) === results[0] ? "BBBB" : "CCCC";
    expect(await Bun.file(join(env.stagingRoot, id, "0")).text()).toBe(`AAAA${winner}`);
  });
});

describe("strict base64", () => {
  test.each([
    ["URL-safe alphabet", "-_-_"],
    ["whitespace inside", "QUJD REVG"],
    ["a trailing newline", "QUJD\n"],
    ["missing padding", "QUI"],
    ["too much padding", "QUJD===="],
    ["padding in the middle", "QU=D"],
    ["non-canonical trailing bits", "QR=="],
    ["a stray character", "QUJD$"],
    ["a non-ASCII character", "QUJDé"],
  ])("refuses %s", async (_name, data) => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(errorOf(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: data }])).code).toBe("invalid_base64");
    expect(await readdir(join(env.stagingRoot, id))).toEqual([]);
  });

  test("decodeStrictBase64 accepts standard base64 only, including padding forms and the empty string", () => {
    expect(decodeStrictBase64("")?.byteLength).toBe(0);
    expect(decodeStrictBase64("QQ==")?.toString()).toBe("A");
    expect(decodeStrictBase64("QUI=")?.toString()).toBe("AB");
    expect(decodeStrictBase64("QUJD")?.toString()).toBe("ABC");
    expect(decodeStrictBase64("+/+/")?.byteLength).toBe(3);
    expect(decodeStrictBase64("QR==")).toBeUndefined();
    expect(decodeStrictBase64("QUJD\r\n")).toBeUndefined();
  });
});

describe("optional size and sha256, verified when given", () => {
  test("neither is needed", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("abc"), last: true }]));
    expect(ok(await call(client, "finish_upload", { upload_id: id })).status).toBe("committed");
  });

  test("a wrong sha256 discards the file, which can then be sent again", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const error = errorOf(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("abc"), sha256: sha("something else"), last: true }]));
    expect(error).toMatchObject({ code: "digest_mismatch", details: { path: "f.txt" } });
    expect(await readdir(join(env.stagingRoot, id))).toEqual([]);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("abc"), sha256: sha("abc"), last: true }]));
    expect(ok(await call(client, "finish_upload", { upload_id: id })).fileCount).toBe(1);
  });

  test("the sha256 is of the whole file, across chunks", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("hello "), sha256: sha("hello world") }]));
    expect(ok(await put(client, id, [{ path: "f.txt", offset: 6, data_base64: b64("world"), last: true }])).files[0]).toEqual({ path: "f.txt", received: 11, complete: true });
  });

  test("a size completes the file by itself, and more bytes than it are refused", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("abcd"), size: 4 }])).files[0].complete).toBe(true);
    expect(errorOf(await put(client, id, [{ path: "g.txt", offset: 0, data_base64: b64("abcde"), size: 4 }])).code).toBe("size_exceeded");
    ok(await put(client, id, [{ path: "h.txt", offset: 0, data_base64: b64("ab"), size: 4 }]));
    expect(errorOf(await put(client, id, [{ path: "h.txt", offset: 2, data_base64: b64("cd"), size: 5 }])).code).toBe("size_changed");
    expect(ok(await put(client, id, [{ path: "h.txt", offset: 2, data_base64: b64("cd"), size: 4 }])).files[0]).toEqual({ path: "h.txt", received: 4, complete: true });
  });

  test("last: true with fewer bytes than the declared size is refused and the file stays open", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(errorOf(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("ab"), size: 4, last: true }])).code).toBe("size_mismatch");
    expect(ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("abcd"), size: 4 }])).files[0].complete).toBe(true);
  });

  test("a size over the per-file limit is refused up front", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(errorOf(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("a"), size: 50_001 }])).code).toBe("file_too_large");
  });
});

describe("limits", () => {
  test("begin_upload reports, and put_files enforces, the limit of an object store whose cache is smaller than configured", async () => {
    await env.cleanup();
    env = (await setupObjectStore({ mode: "artifact-hosting", mcp, cacheBytes: 300, limits: { maxEntries: 3, maxTotalBytes: 2_000, maxFileBytes: 20, maxPathBytes: 50, maxDynamicFileBytes: 400 } })) as unknown as Env; // only the server is used
    const { client, projectId } = await admin();
    const started = ok(await call(client, "begin_upload", { project_id: projectId }));
    expect(started.limits).toMatchObject({ maxFileBytes: 20, maxDynamicFileBytes: 300 });
    expect(errorOf(await put(client, started.uploadId as string, [{ path: "server", offset: 0, data_base64: b64("a"), size: 301 }]))).toMatchObject({ code: "file_too_large", details: { limit: 300 } });
  });

  test("a file over the static per-file limit is accepted in a dynamic artifact and refused at finish in a static one", async () => {
    await env.cleanup();
    env = await setup({ mode: "artifact-hosting", mcp, limits: { maxEntries: 3, maxTotalBytes: 2_000, maxFileBytes: 20, maxPathBytes: 50, maxDynamicFileBytes: 400 } });
    const { client, projectId } = await admin();

    const started = ok(await call(client, "begin_upload", { project_id: projectId }));
    expect(started.limits).toMatchObject({ maxFileBytes: 20, maxDynamicFileBytes: 400 });
    const staticId = started.uploadId as string;
    expect(errorOf(await put(client, staticId, [{ path: "big.bin", offset: 0, data_base64: b64("a"), size: 401 }])).code).toBe("file_too_large");
    ok(await put(client, staticId, [{ path: "big.bin", offset: 0, data_base64: b64("x".repeat(100)), last: true }]));
    expect(errorOf(await call(client, "finish_upload", { upload_id: staticId }))).toMatchObject({ code: "invalid_manifest", details: { reason: "file-too-large" } });

    const elf = `\x7fELF\x02\x01\x01${"\0".repeat(9)}\x02\0\x3e\0\x01\0\0\0\0\x10\x40\0${"\0".repeat(36)}${"x".repeat(100)}`;
    const descriptor = JSON.stringify({ schema: 1, kind: "binary", runtime: "linux-x64-v1", entry: "server", health: { path: "/h" } });
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "server", offset: 0, data_base64: b64(elf), last: true }]));
    ok(await put(client, id, [{ path: ".manyforge/runtime.json", offset: 0, data_base64: b64(descriptor), last: true }]));
    expect(ok(await call(client, "finish_upload", { upload_id: id }))).toMatchObject({ fileCount: 2, runtime: { kind: "binary" } });
  });

  test("bytes per file, bytes in total and files in total", async () => {
    await env.cleanup();
    env = await setup({ mcp, limits: { maxEntries: 3, maxTotalBytes: 30, maxFileBytes: 20, maxPathBytes: 50 } });
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(errorOf(await put(client, id, [{ path: "big.bin", offset: 0, data_base64: b64("x".repeat(21)) }])).code).toBe("file_too_large");
    ok(await put(client, id, [{ path: "one", offset: 0, data_base64: b64("x".repeat(15)), last: true }]));
    ok(await put(client, id, [{ path: "two", offset: 0, data_base64: b64("x".repeat(10)), last: true }]));
    expect(errorOf(await put(client, id, [{ path: "three", offset: 0, data_base64: b64("x".repeat(6)), last: true }])).code).toBe("upload_too_large");
    ok(await put(client, id, [{ path: "three", offset: 0, data_base64: b64("x".repeat(5)), last: true }]));
    expect(errorOf(await put(client, id, [{ path: "four", offset: 0, data_base64: b64("") , last: true }])).code).toBe("too_many_files");
    // a path over the configured path limit
    expect(errorOf(await put(client, id, [{ path: "p".repeat(51), offset: 0, data_base64: b64("") }])).code).toBe("invalid_path");
    // what was accepted still commits
    expect(ok(await call(client, "finish_upload", { upload_id: id })).fileCount).toBe(3);
  });

  test("bytes per call, files per call and the staging area as a whole", async () => {
    await env.cleanup();
    env = await setup({ mcp, uploadTuning: { maxBytesPerCall: 100, maxFilesPerCall: 2, maxStagingBytes: 200 } });
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(errorOf(await put(client, id, [{ path: "a", offset: 0, data_base64: b64("x".repeat(101)) }])).code).toBe("call_too_large");
    expect(errorOf(await put(client, id, [{ path: "x1", offset: 0, data_base64: b64("x".repeat(60)) }, { path: "x2", offset: 0, data_base64: b64("x".repeat(60)) }])).code).toBe("call_too_large"); // x1 was applied before x2 broke the budget
    expect(errorOf(await put(client, id, [{ path: "a", offset: 0, data_base64: "" }, { path: "b", offset: 0, data_base64: "" }, { path: "c", offset: 0, data_base64: "" }])).code).toBe("call_too_large");
    ok(await put(client, id, [{ path: "a", offset: 0, data_base64: b64("x".repeat(100)) }]));
    const other = await begin(client, projectId);
    expect(errorOf(await put(client, other, [{ path: "z", offset: 0, data_base64: b64("x".repeat(60)) }])).code).toBe("server_busy");
    // aborting frees the space
    ok(await call(client, "abort_upload", { upload_id: id }));
    ok(await put(client, other, [{ path: "z", offset: 0, data_base64: b64("x".repeat(60)) }]));
  });

  test("open uploads per grant and in total", async () => {
    await env.cleanup();
    env = await setup({ mcp, uploadTuning: { maxSessions: 3 } });
    const a = await admin();
    const first = await begin(a.client, a.projectId);
    await begin(a.client, a.projectId);
    expect(errorOf(await call(a.client, "begin_upload", { project_id: a.projectId }))).toMatchObject({ kind: "tool", code: "too_many_uploads" });
    ok(await call(a.client, "abort_upload", { upload_id: first }));
    await begin(a.client, a.projectId); // a slot is free again
    const b = await authorizedClient(env);
    await begin(b.client, a.projectId);
    expect(errorOf(await call(b.client, "begin_upload", { project_id: a.projectId })).code).toBe("server_busy");
  });

  test("a committed upload no longer counts as open", async () => {
    const { client, projectId } = await admin();
    for (let i = 0; i < 4; i++) {
      const id = await begin(client, projectId);
      ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64(`v${i}`), last: true }]));
      ok(await call(client, "finish_upload", { upload_id: id }));
    }
  });
});

describe("authorization", () => {
  test("an upload belongs to the grant that began it: another grant sees it as unknown", async () => {
    const a = await admin();
    const b = await authorizedClient(env);
    const id = await begin(a.client, a.projectId);
    for (const reply of [
      await put(b.client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x") }]),
      await call(b.client, "finish_upload", { upload_id: id }),
      await call(b.client, "abort_upload", { upload_id: id }),
    ]) {
      expect(errorOf(reply)).toMatchObject({ kind: "tool", code: "upload_not_found" });
    }
    ok(await put(a.client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x") }])); // still the owner's
    // and an unknown id looks the same
    expect(errorOf(await call(a.client, "finish_upload", { upload_id: "mfu_" + "A".repeat(22) })).code).toBe("upload_not_found");
  });

  test("a project-narrowed grant can only begin uploads for its own project (404 otherwise, like every route)", async () => {
    const mine = await createProject(env);
    const other = await createProject(env);
    const { client } = await authorizedClient(env, `project:${mine.id}`);
    expect(await begin(client, mine.id)).toMatch(/^mfu_/);
    expect(errorOf(await call(client, "begin_upload", { project_id: other.id }))).toMatchObject({ kind: "api", status: 404, code: "project_not_found" });
    expect(errorOf(await call(client, "begin_upload", { project_id: "prj_00000000-0000-4000-8000-000000000000" }))).toMatchObject({ kind: "api", status: 404 });
    expect(await stagedNames()).toHaveLength(1);
  });

  test("a revoked grant cannot continue: /mcp answers 401 and the staged files stay until they expire", async () => {
    const { client, projectId, provider } = await admin();
    const id = await begin(client, projectId);
    env.server.oauth.revokeClient(provider.info?.client_id as string);
    const stale = await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x") }]).then(
      () => "answered",
      () => "rejected",
    );
    expect(stale).toBe("rejected");
    env.clock.now += 61 * MINUTE;
    await env.server.sweepUploads();
    expect(await stagedNames()).toEqual([]);
  });

  test("malformed arguments are rejected before the tool runs: bad upload id, unknown field, no files, too many files", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    const refused = async (name: string, args: Record<string, unknown>) =>
      call(client, name, args).then(
        (reply) => reply.isError === true,
        () => true,
      );
    expect(await refused("put_files", { upload_id: "../etc", files: [{ path: "a", offset: 0, data_base64: "" }] })).toBe(true);
    expect(await refused("put_files", { upload_id: id, files: [] })).toBe(true);
    expect(await refused("put_files", { upload_id: id, files: [{ path: "a", offset: 0, data_base64: "", extra: 1 }] })).toBe(true);
    expect(await refused("put_files", { upload_id: id, files: [{ path: "a", offset: -1, data_base64: "" }] })).toBe(true);
    expect(await refused("put_files", { upload_id: id, files: [{ path: "a", offset: 0, data_base64: "", sha256: "ABC" }] })).toBe(true);
    expect(await refused("put_files", { upload_id: id, files: Array.from({ length: 51 }, (_, i) => ({ path: `f${i}`, offset: 0, data_base64: "" })) })).toBe(true);
    expect(await refused("finish_upload", { upload_id: id, extra: true })).toBe(true);
    expect(await refused("begin_upload", { project_id: "../x" })).toBe(true);
  });
});

describe("lifetime", () => {
  test("an idle upload expires after 15 minutes and its files are swept", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x") }]));
    env.clock.now += 14 * MINUTE;
    ok(await put(client, id, [{ path: "f.txt", offset: 1, data_base64: b64("y") }])); // activity keeps it alive
    env.clock.now += 14 * MINUTE;
    expect(await stagedNames()).toEqual([id]);
    ok(await put(client, id, [{ path: "f.txt", offset: 2, data_base64: b64("z") }]));
    env.clock.now += 15 * MINUTE;
    expect(errorOf(await call(client, "finish_upload", { upload_id: id })).code).toBe("upload_not_found");
    await env.server.sweepUploads();
    expect(await stagedNames()).toEqual([]);
  });

  test("an upload has a hard lifetime of one hour however busy it is", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    let offset = 0;
    for (let i = 0; i < 6; i++) {
      env.clock.now += 10 * MINUTE - 1000;
      ok(await put(client, id, [{ path: "f.txt", offset, data_base64: b64("x") }]));
      offset += 1;
    }
    env.clock.now += 10 * MINUTE;
    expect(errorOf(await put(client, id, [{ path: "f.txt", offset, data_base64: b64("x") }])).code).toBe("upload_not_found");
    await env.server.sweepUploads();
    expect(await stagedNames()).toEqual([]);
  });

  test("begin_upload sweeps expired uploads, so a forgotten one never blocks the grant", async () => {
    const { client, projectId } = await admin();
    await begin(client, projectId);
    await begin(client, projectId);
    env.clock.now += 16 * MINUTE;
    await begin(client, projectId);
    expect(await stagedNames()).toHaveLength(1);
  });

  test("a committed upload answers finish_upload for ten minutes more, then is forgotten", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x"), last: true }]));
    const done = ok(await call(client, "finish_upload", { upload_id: id }));
    env.clock.now += 9 * MINUTE;
    expect(ok(await call(client, "finish_upload", { upload_id: id }))).toEqual(done);
    env.clock.now += 2 * MINUTE;
    await env.server.sweepUploads();
    expect(errorOf(await call(client, "finish_upload", { upload_id: id })).code).toBe("upload_not_found");
  });
});

describe("finish and abort", () => {
  test("finish refuses an empty upload and incomplete files, naming them", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    expect(errorOf(await call(client, "finish_upload", { upload_id: id })).code).toBe("empty_upload");
    ok(await put(client, id, [{ path: "done.txt", offset: 0, data_base64: b64("x"), last: true }, { path: "open.txt", offset: 0, data_base64: b64("ab"), size: 5 }]));
    const error = errorOf(await call(client, "finish_upload", { upload_id: id }));
    expect(error).toMatchObject({ code: "incomplete_files", details: { count: 1, paths: [{ path: "open.txt", received: 2, size: 5 }] } });
    ok(await put(client, id, [{ path: "open.txt", offset: 2, data_base64: b64("cde") }]));
    expect(ok(await call(client, "finish_upload", { upload_id: id })).fileCount).toBe(2);
  });

  test("a committed upload takes no more chunks; abort then forgets it", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x"), last: true }]));
    ok(await call(client, "finish_upload", { upload_id: id }));
    expect(errorOf(await put(client, id, [{ path: "g.txt", offset: 0, data_base64: b64("x") }])).code).toBe("upload_finished");
    expect(ok(await call(client, "abort_upload", { upload_id: id }))).toEqual({ uploadId: id, aborted: true });
    expect(errorOf(await call(client, "abort_upload", { upload_id: id })).code).toBe("upload_not_found");
  });

  test("a commit the real REST path refuses is reported with its code, keeps the staged files and can be retried", async () => {
    await env.cleanup();
    env = await setup({ mcp, mode: "disabled" });
    const { client, projectId } = await admin(); // create_project still works in the disabled mode
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x"), last: true }]));
    expect(errorOf(await call(client, "finish_upload", { upload_id: id }))).toMatchObject({ kind: "api", status: 503, code: "static_mode_disabled" });
    expect((await readdir(join(env.stagingRoot, id))).length).toBe(1);
    expect(errorOf(await call(client, "finish_upload", { upload_id: id })).code).toBe("static_mode_disabled"); // retried, refused again
    ok(await call(client, "abort_upload", { upload_id: id }));
  });

  test("the artifact store's own limits still apply to what is committed", async () => {
    await env.cleanup();
    env = await setup({ mcp, limits: { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 } });
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x"), last: true }]));
    expect(ok(await call(client, "finish_upload", { upload_id: id })).digest).toBe(encodeArtifactUpload({ "f.txt": "x" }).digest);
  });
});

describe("UploadStaging with a slow or failing commit", () => {
  function staging(over: { upload: (projectId: string) => Promise<unknown> }, tuning: { finishWaitMs?: number } = {}) {
    const clock = { now: 1_000_000 };
    const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 };
    const hooks = new UploadStaging({ root: env.stagingRoot, limits, now: () => clock.now, finishWaitMs: 30, ...tuning }).hooksFor("grant-1", {
      listReleases: async () => ({ current: null, siteUrl: null, history: [] }),
      uploadArtifact: (async (projectId: string) => over.upload(projectId)) as never,
    });
    return { hooks, clock };
  }
  const file = { path: "f.txt", offset: 0, dataBase64: b64("x"), last: true };

  test("finish_upload answers committing after its wait, and calling it again is idempotent until the result is there", async () => {
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { hooks } = staging({
      upload: async () => {
        calls += 1;
        await gate;
        return { digest: "d".repeat(64), created: true, fileCount: 1, totalBytes: 1 };
      },
    });
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [file]);
    expect(await hooks.finish(uploadId)).toEqual({ status: "committing" });
    expect(await hooks.finish(uploadId)).toEqual({ status: "committing" }); // still running: the same commit, not a second one
    expect(calls).toBe(1);
    await expect(hooks.put(uploadId, [{ ...file, path: "g.txt" }])).rejects.toMatchObject({ code: "upload_busy" });
    await expect(hooks.abort(uploadId)).rejects.toMatchObject({ code: "upload_busy" });
    release();
    const done = await hooks.finish(uploadId);
    expect(done).toMatchObject({ status: "committed", digest: "d".repeat(64), projectId: "prj_x" });
    expect(await hooks.finish(uploadId)).toEqual(done);
    expect(calls).toBe(1);
  });

  test("a commit that fails after the caller stopped waiting is reported once, then the upload can be retried", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let attempt = 0;
    const { hooks } = staging({
      upload: async () => {
        attempt += 1;
        if (attempt === 1) {
          await gate;
          throw new Error("disk full");
        }
        return { digest: "e".repeat(64), created: false, fileCount: 1, totalBytes: 1 };
      },
    });
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [file]);
    expect(await hooks.finish(uploadId)).toEqual({ status: "committing" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20)); // the background commit fails
    await expect(hooks.finish(uploadId)).rejects.toThrow("disk full"); // reported once
    expect(await hooks.finish(uploadId)).toMatchObject({ status: "committed", digest: "e".repeat(64) }); // then retried
    expect(attempt).toBe(2);
  });

  test("a failure while the caller is still waiting is reported by that call only", async () => {
    let attempt = 0;
    const { hooks } = staging({
      upload: async () => {
        attempt += 1;
        if (attempt === 1) throw new ToolInputError("boom", "first try fails");
        return { digest: "f".repeat(64), created: true, fileCount: 1, totalBytes: 1 };
      },
    });
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [file]);
    await expect(hooks.finish(uploadId)).rejects.toMatchObject({ code: "boom" });
    expect(await hooks.finish(uploadId)).toMatchObject({ status: "committed" }); // not reported twice
  });

  test("the commit reads the staged files by index and hands the SDK the manifest the files describe", async () => {
    let seen: { manifest: any; bodies: Record<string, string> } | undefined;
    const clock = { now: 1_000_000 };
    const hooks = new UploadStaging({ root: env.stagingRoot, limits: { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 }, now: () => clock.now }).hooksFor("g", {
      listReleases: async () => ({ current: null, siteUrl: null, history: [] }),
      uploadArtifact: (async (_project: string, manifest: any, source: (entry: any) => AsyncIterable<Uint8Array>) => {
        const bodies: Record<string, string> = {};
        for (const entry of manifest.entries) {
          let text = "";
          for await (const chunk of source(entry)) text += new TextDecoder().decode(chunk);
          bodies[entry.path] = text;
        }
        seen = { manifest, bodies };
        return { digest: manifest.digest, created: true, fileCount: manifest.entries.length, totalBytes: manifest.totalBytes };
      }) as never,
    });
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [{ path: "b/two.txt", offset: 0, dataBase64: b64("22"), last: true }, { path: "a.txt", offset: 0, dataBase64: b64("1"), last: true }]);
    await hooks.finish(uploadId);
    expect(seen?.bodies).toEqual({ "a.txt": "1", "b/two.txt": "22" });
    expect(seen?.manifest.entries).toEqual([
      { path: "a.txt", size: 1, sha256: sha("1") },
      { path: "b/two.txt", size: 2, sha256: sha("22") },
    ]);
  });
});

describe("shutdown", () => {
  test("shutdownUploads deletes every staged file", async () => {
    const { client, projectId } = await admin();
    const id = await begin(client, projectId);
    ok(await put(client, id, [{ path: "f.txt", offset: 0, data_base64: b64("x") }]));
    expect(await stagedNames()).toEqual([id]);
    await env.server.shutdownUploads();
    expect(await stagedNames()).toEqual([]);
  });
});

// ---- audit findings M4, L1, L2 -----------------------------------------------------------------------

describe("M4: session slots are reserved before any await, and released on failure", () => {
  const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const slowProject = (ms = 20, fail?: () => boolean) =>
    ({
      listReleases: async () => {
        await sleep(ms);
        if (fail?.()) throw new ToolInputError("project_check_failed", "no");
        return { current: null, siteUrl: null, history: [] };
      },
      uploadArtifact: (async () => ({ digest: "d".repeat(64), created: true, fileCount: 1, totalBytes: 1 })) as never,
    }) as never;
  const make = (over: ConstructorParameters<typeof UploadStaging>[0] extends infer O ? Partial<O> : never = {}) => {
    const clock = { now: 1_000_000 };
    return new UploadStaging({ root: env.stagingRoot, limits, now: () => clock.now, ...over });
  };
  const codes = (results: PromiseSettledResult<unknown>[]) => results.filter((r) => r.status === "rejected").map((r) => ((r as PromiseRejectedResult).reason as { code: string }).code);

  test("parallel begin_upload calls from one grant never exceed the per-grant limit", async () => {
    const staging = make({ maxSessionsPerGrant: 2 });
    const hooks = staging.hooksFor("grant-a", slowProject());
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => hooks.begin("prj_x")));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(codes(results)).toEqual(Array(6).fill("too_many_uploads"));
    expect(staging.sessionCount).toBe(2);
    expect(await stagedNames()).toHaveLength(2);
  });

  test("parallel begin_upload calls across grants never exceed the global limit", async () => {
    const staging = make({ maxSessionsPerGrant: 2, maxSessions: 3 });
    const results = await Promise.allSettled(["a", "b", "c", "d", "e"].map((grant) => staging.hooksFor(grant, slowProject()).begin("prj_x")));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(codes(results)).toEqual(["server_busy", "server_busy"]);
    expect(staging.sessionCount).toBe(3);
    expect(await stagedNames()).toHaveLength(3);
  });

  test("a begin that fails the project check releases its slot: in-flight calls hold slots, failed ones give them back", async () => {
    const staging = make({ maxSessionsPerGrant: 2 });
    let failing = true;
    const hooks = staging.hooksFor("grant-a", slowProject(10, () => failing));
    const together = await Promise.allSettled(Array.from({ length: 5 }, () => hooks.begin("prj_x")));
    // two calls held the two slots while their project check ran; the other three were refused at once
    expect(codes(together).sort()).toEqual(["project_check_failed", "project_check_failed", "too_many_uploads", "too_many_uploads", "too_many_uploads"]);
    expect(staging.sessionCount).toBe(0); // and the failures gave their slots back
    expect(await stagedNames()).toEqual([]);
    failing = false;
    const later = await Promise.allSettled(Array.from({ length: 3 }, () => hooks.begin("prj_x")));
    expect(later.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await stagedNames()).toHaveLength(2);
    // one at a time, failures never leak a slot
    const serial = make({ maxSessionsPerGrant: 1 }).hooksFor("grant-b", slowProject(1, () => true));
    for (let i = 0; i < 4; i++) await expect(serial.begin("prj_x")).rejects.toMatchObject({ code: "project_check_failed" });
  });

  test("a begin that cannot create its directory releases its slot and leaves nothing behind", async () => {
    const blocker = join(env.workDir, "not-a-directory");
    await writeFile(blocker, "x");
    const staging = make({ root: blocker, maxSessionsPerGrant: 1 });
    const hooks = staging.hooksFor("grant-a", slowProject(1));
    await expect(hooks.begin("prj_x")).rejects.toBeDefined();
    expect(staging.sessionCount).toBe(0);
    await expect(hooks.begin("prj_x")).rejects.not.toMatchObject({ code: "too_many_uploads" });
  });

  test("an expired session frees its slot synchronously, so a begin right after expiry is not refused", async () => {
    const clock = { now: 1_000_000 };
    const staging = new UploadStaging({ root: env.stagingRoot, limits, now: () => clock.now, maxSessionsPerGrant: 1 });
    const hooks = staging.hooksFor("grant-a", slowProject(1));
    await hooks.begin("prj_x");
    clock.now += 16 * MINUTE;
    const results = await Promise.allSettled([hooks.begin("prj_x"), hooks.begin("prj_x")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(staging.sessionCount).toBe(1);
  });
});

describe("L1: staged bytes are reserved before the write, and rolled back on failure", () => {
  const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 };
  const project = {
    listReleases: async () => ({ current: null, siteUrl: null, history: [] }),
    uploadArtifact: (async () => ({ digest: "d".repeat(64), created: true, fileCount: 1, totalBytes: 1 })) as never,
  } as never;
  const make = (over: Record<string, unknown> = {}) => new UploadStaging({ root: env.stagingRoot, limits, now: () => 1_000_000, ...over });
  const chunk = (path: string, text: string, offset = 0) => ({ path, offset, dataBase64: b64(text) });

  test("parallel puts into different sessions never exceed the staging cap", async () => {
    const staging = make({ maxStagingBytes: 150, maxSessionsPerGrant: 5 });
    const hooks = staging.hooksFor("g", project);
    const ids = await Promise.all([hooks.begin("prj_x"), hooks.begin("prj_x"), hooks.begin("prj_x")]);
    const results = await Promise.allSettled(ids.map(({ uploadId }) => hooks.put(uploadId, [chunk("f", "x".repeat(60))])));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected").map((r) => ((r as PromiseRejectedResult).reason as { code: string }).code)).toEqual(["server_busy"]);
    expect(staging.stagedBytes).toBe(120);
    let onDisk = 0;
    for (const { uploadId } of ids) for (const name of await readdir(join(env.stagingRoot, uploadId))) onDisk += (await stat(join(env.stagingRoot, uploadId, name))).size;
    expect(onDisk).toBe(120);
  });

  test("a write that fails gives its bytes back, and the file can be retried at the same offset", async () => {
    const staging = make({ maxStagingBytes: 100 });
    const hooks = staging.hooksFor("g", project);
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [chunk("f", "A".repeat(40))]);
    expect(staging.stagedBytes).toBe(40);
    await rm(join(env.stagingRoot, uploadId), { recursive: true }); // the disk side disappears under it
    await expect(hooks.put(uploadId, [chunk("f", "B".repeat(50), 40)])).rejects.toBeDefined();
    expect(staging.stagedBytes).toBe(40); // the 50 reserved bytes were returned
    await mkdir(join(env.stagingRoot, uploadId), { mode: 0o700 });
    await writeFile(join(env.stagingRoot, uploadId, "0"), "A".repeat(40), { mode: 0o600 });
    const retry = await hooks.put(uploadId, [chunk("f", "B".repeat(50), 40)]); // not offset_mismatch: received never moved
    expect(retry.files[0]).toEqual({ path: "f", received: 90, complete: false });
    expect(staging.stagedBytes).toBe(90);
  });

  test("a rejected chunk (over a limit) reserves nothing", async () => {
    const staging = make({ maxStagingBytes: 100 });
    const hooks = staging.hooksFor("g", project);
    const { uploadId } = await hooks.begin("prj_x");
    await expect(hooks.put(uploadId, [chunk("f", "x".repeat(101))])).rejects.toMatchObject({ code: "server_busy" });
    expect(staging.stagedBytes).toBe(0);
    await hooks.put(uploadId, [chunk("g", "x".repeat(100))]);
    expect(staging.stagedBytes).toBe(100);
  });

  test("abort and expiry return exactly what was staged", async () => {
    const staging = make({ maxStagingBytes: 1000 });
    const hooks = staging.hooksFor("g", project);
    const a = await hooks.begin("prj_x");
    const b = await hooks.begin("prj_x");
    await hooks.put(a.uploadId, [chunk("f", "x".repeat(30))]);
    await hooks.put(b.uploadId, [chunk("f", "x".repeat(50))]);
    expect(staging.stagedBytes).toBe(80);
    await hooks.abort(a.uploadId);
    expect(staging.stagedBytes).toBe(50);
    await staging.shutdown();
    expect(staging.stagedBytes).toBe(0);
  });
});

describe("L2: bytes are written at an explicit position", () => {
  const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 };
  let digest = "";
  const project = {
    listReleases: async () => ({ current: null, siteUrl: null, history: [] }),
    uploadArtifact: (async (_p: string, manifest: { digest: string }) => {
      digest = manifest.digest;
      return { digest: manifest.digest, created: true, fileCount: 1, totalBytes: 1 };
    }) as never,
  } as never;
  const make = () => new UploadStaging({ root: env.stagingRoot, limits, now: () => 1_000_000 });

  test("junk left in the file beyond the received count is overwritten, not appended after", async () => {
    const hooks = make().hooksFor("g", project);
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [{ path: "f.txt", offset: 0, dataBase64: b64("AAAA") }]);
    const file = join(env.stagingRoot, uploadId, "0");
    await Bun.write(file, "AAAAJUNKJUNKJUNK"); // what a half-finished earlier write could have left
    await hooks.put(uploadId, [{ path: "f.txt", offset: 4, dataBase64: b64("BBBB"), last: true }]);
    expect(await Bun.file(file).text()).toBe("AAAABBBB"); // append mode would have produced AAAAJUNKJUNKJUNKBBBB
    await hooks.finish(uploadId);
    expect(digest).toBe(encodeArtifactUpload({ "f.txt": "AAAABBBB" }).digest);
  });

  test("a shorter retry leaves no longer tail: the file is cut to the received count", async () => {
    const hooks = make().hooksFor("g", project);
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [{ path: "f.txt", offset: 0, dataBase64: b64("AAAA") }]);
    const file = join(env.stagingRoot, uploadId, "0");
    await Bun.write(file, "AAAA" + "x".repeat(50));
    await hooks.put(uploadId, [{ path: "f.txt", offset: 4, dataBase64: b64("BB"), last: true }]);
    expect(await Bun.file(file).text()).toBe("AAAABB");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("the first write of a file creates it with mode 0600 and no leftovers", async () => {
    const hooks = make().hooksFor("g", project);
    const { uploadId } = await hooks.begin("prj_x");
    await hooks.put(uploadId, [{ path: "f.txt", offset: 0, dataBase64: b64("hello"), last: true }]);
    const file = join(env.stagingRoot, uploadId, "0");
    expect(await Bun.file(file).text()).toBe("hello");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
