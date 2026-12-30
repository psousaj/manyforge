/**
 * Runtime descriptors of dynamic artifacts (ADR 0012, block 1): validation while the upload streams, the
 * derived `artifact_runtimes` row, the `runtime` field of the upload response (REST and MCP), the modes, and
 * the platform directory that is never served.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { RUNTIME_CATALOG, ensureArtifactRuntime } from "@manyforge/artifacts";
import { ArtifactRuntimeStore } from "@manyforge/storage";
import { authorizedClient } from "./mcp-test-support";
import { api, call, createProject, MGMT, setup, setupObjectStore, siteHost, testMcpConfig, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const DESCRIPTOR = {
  schema: 1,
  kind: "astro-ssr",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz" },
  env: { required: ["DATABASE_URL"], optional: ["SENTRY_DSN"] },
};
const IMAGE = RUNTIME_CATALOG["bun-1.4.5"]?.image as string;

const dynamicSite = (descriptor: unknown = DESCRIPTOR, extra: Record<string, string> = {}): Record<string, string> => ({
  "server/entry.mjs": "export default {};",
  "client/index.html": "<h1>dynamic</h1>",
  ...extra,
  ".manyforge/runtime.json": typeof descriptor === "string" ? descriptor : JSON.stringify(descriptor),
});
/** Enough of an ELF64 x86-64 executable for the upload check; all ASCII, so it survives the text encoding. */
const ELF = `\x7fELF\x02\x01\x01${"\0".repeat(9)}\x02\0\x3e\0\x01\0\0\0\0\x10\x40\0${"\0".repeat(36)}code`;
const BINARY = { schema: 1, kind: "binary", runtime: "linux-x64-v1", entry: "server", health: { path: "/health" } };
const binarySite = (program: string, descriptor: unknown = BINARY): Record<string, string> => ({
  server: program,
  ".manyforge/runtime.json": JSON.stringify(descriptor),
});

const STATIC_SITE = { "index.html": "<h1>static</h1>", "about/index.html": "<h1>about</h1>" };

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function upload(e: Pick<Env, "server">, projectId: string, token: string, files: Record<string, string>) {
  const encoded = encodeArtifactUpload(files);
  const reply = await call(e.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token));
  return { reply, digest: encoded.digest };
}
const stagingEntries = (e: Env) => readdir(join(e.storeRoot, ".staging"));
const rows = (e: Pick<Env, "storage">) => e.storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM artifact_runtimes").get()?.n;

describe("artifact-hosting mode: a valid dynamic artifact", () => {
  test("is stored, recorded, and answered with its runtime summary; static uploads answer null", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);

    const dyn = await upload(env, id, token, dynamicSite());
    expect(dyn.reply.status).toBe(201);
    expect(dyn.reply.json).toEqual({
      digest: dyn.digest,
      created: true,
      fileCount: 3,
      totalBytes: expect.any(Number),
      runtime: {
        kind: "astro-ssr",
        runtime: "bun-1.4.5",
        entry: "server/entry.mjs",
        healthPath: "/healthz",
        env: { required: ["DATABASE_URL"], optional: ["SENTRY_DSN"] },
      },
    });
    // the digest is the digest of the files; the descriptor is an ordinary entry
    expect(dyn.digest).toBe(encodeArtifactUpload(dynamicSite()).digest);
    expect(new ArtifactRuntimeStore(env.storage.db).get(id, dyn.digest)).toMatchObject({
      kind: "astro-ssr",
      runtime: "bun-1.4.5",
      imageRef: IMAGE,
      entry: "server/entry.mjs",
      port: 3000,
      health: { path: "/healthz", timeoutSeconds: 30 },
      env: { required: ["DATABASE_URL"], optional: ["SENTRY_DSN"] },
    });

    const stat = await upload(env, id, token, STATIC_SITE);
    expect(stat.reply.status).toBe(201);
    expect(stat.reply.json.runtime).toBeNull();
    expect(stat.digest).toBe(encodeArtifactUpload(STATIC_SITE).digest);
    expect(rows(env)).toBe(1);
  });

  test("a binary app is stored with its kind and image; a file that cannot be run is refused on `entry` and nothing is committed", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);

    const ok = await upload(env, id, token, binarySite(ELF));
    expect(ok.reply.status).toBe(201);
    expect(ok.reply.json.runtime).toEqual({ kind: "binary", runtime: "linux-x64-v1", entry: "server", healthPath: "/health", env: { required: [], optional: [] } });
    expect(new ArtifactRuntimeStore(env.storage.db).get(id, ok.digest)).toMatchObject({ kind: "binary", imageRef: RUNTIME_CATALOG["linux-x64-v1"]?.image as string });

    const cases: Array<[Record<string, string>, { field: string; reason: string }]> = [
      [binarySite("#!/bin/sh\nSECRET-SCRIPT\n"), { field: "entry", reason: "not-elf" }],
      [binarySite(ELF.replace("\x3e", "\x28")), { field: "entry", reason: "wrong-architecture" }],
      [binarySite(ELF.replace("\x02\0\x3e", "\x01\0\x3e")), { field: "entry", reason: "not-executable" }],
      [binarySite(ELF, { ...BINARY, entry: "missing" }), { field: "entry", reason: "not-in-manifest" }],
      [binarySite(ELF, { ...BINARY, runtime: "bun-1.4.5" }), { field: "runtime", reason: "kind-mismatch" }],
    ];
    for (const [files, details] of cases) {
      const refused = await upload(env, id, token, files);
      expect(refused.reply.status).toBe(422);
      expect(refused.reply.json.error).toMatchObject({ code: "runtime_descriptor_invalid", details });
      expect(JSON.stringify(refused.reply.json)).not.toContain("SECRET-SCRIPT");
      expect(await env.artifacts.lookup(id, refused.digest)).toBeUndefined();
    }
    expect(rows(env)).toBe(1);
    expect(await stagingEntries(env)).toEqual([]);
  });

  test("the same artifact again is 200 created:false with the same summary and no second row", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const first = await upload(env, id, token, dynamicSite());
    const again = await upload(env, id, token, dynamicSite());
    expect(again.reply.status).toBe(200);
    expect(again.reply.json).toEqual({ ...first.reply.json, created: false });
    expect(rows(env)).toBe(1);
  });

  test("the same bytes in two projects are two rows, each project's own", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const a = await createProject(env);
    const b = await createProject(env);
    const one = await upload(env, a.id, a.token, dynamicSite());
    const two = await upload(env, b.id, b.token, dynamicSite());
    expect(one.digest).toBe(two.digest);
    expect(rows(env)).toBe(2);
  });

  test("works over object storage too", async () => {
    const s3 = await setupObjectStore({ mode: "artifact-hosting" });
    try {
      const { id, token } = await createProject(s3);
      const ok = await upload(s3, id, token, dynamicSite());
      expect(ok.reply.status).toBe(201);
      expect(ok.reply.json.runtime).toMatchObject({ kind: "astro-ssr" });
      const bad = await upload(s3, id, token, dynamicSite({ ...DESCRIPTOR, port: 22 }));
      expect(bad.reply.status).toBe(422);
      expect(bad.reply.json.error.code).toBe("runtime_descriptor_invalid");
      expect(await s3.artifacts.lookup(id, bad.digest)).toBeUndefined();
      expect(s3.internalErrors).toEqual([]);
    } finally {
      await s3.cleanup();
    }
  });

  test("a derived row lost with the database is rebuilt from the artifact", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const { digest } = await upload(env, id, token, dynamicSite());
    // What a restore of an older database looks like: the artifact is in the store, its row is not. The
    // immutability triggers are dropped on this throwaway handle only.
    env.storage.sqlite.exec("DROP TRIGGER artifact_runtimes_no_delete");
    env.storage.sqlite.exec("DELETE FROM artifact_runtimes");
    const runtimes = new ArtifactRuntimeStore(env.storage.db);
    expect(runtimes.get(id, digest)).toBeUndefined();
    const rebuilt = await ensureArtifactRuntime({ artifacts: env.artifacts, runtimes }, id, digest);
    expect(rebuilt).toMatchObject({ projectId: id, digest, kind: "astro-ssr", imageRef: IMAGE, entry: "server/entry.mjs" });
    expect(runtimes.get(id, digest)).toEqual(rebuilt as never);
    // a static artifact has nothing to rebuild
    const stat = await upload(env, id, token, STATIC_SITE);
    expect(await ensureArtifactRuntime({ artifacts: env.artifacts, runtimes }, id, stat.digest)).toBeUndefined();
  });
});

describe("a declared guest memory (memoryMiB) and the operator's bounds", () => {
  const withMemory = (memoryMiB: unknown) => dynamicSite({ ...DESCRIPTOR, memoryMiB }, { "zzz-after.txt": "after the descriptor in manifest order" });

  test("within the operator's minimum and maximum it is stored with the descriptor and echoed to nothing", async () => {
    env = await setup({ mode: "artifact-hosting", hosting: { config: { instanceMinMemoryMiB: 128, instanceMaxMemoryMiB: 384 } } });
    const { id, token } = await createProject(env);
    for (const memoryMiB of [128, 256, 384]) {
      const { reply, digest } = await upload(env, id, token, withMemory(memoryMiB));
      expect(reply.status).toBe(201);
      expect(new ArtifactRuntimeStore(env.storage.db).get(id, digest)?.memoryMiB).toBe(memoryMiB);
    }
    const { reply: plain, digest } = await upload(env, id, token, dynamicSite());
    expect(plain.status).toBe(201);
    expect(new ArtifactRuntimeStore(env.storage.db).get(id, digest)?.memoryMiB).toBeUndefined();
  });

  test.each([
    ["below the operator's minimum", 127],
    ["above the operator's maximum", 385],
    ["below the guest floor", 95],
    ["above the ceiling", 4097],
    ["zero", 0],
    ["negative", -1],
  ])("%s is 422 runtime_descriptor_invalid memoryMiB out-of-range, and nothing is committed", async (_name, memoryMiB) => {
    env = await setup({ mode: "artifact-hosting", hosting: { config: { instanceMinMemoryMiB: 128, instanceMaxMemoryMiB: 384 } } });
    const { id, token } = await createProject(env);
    const { reply, digest } = await upload(env, id, token, withMemory(memoryMiB));
    expect(reply.status).toBe(422);
    expect(reply.json.error).toMatchObject({ code: "runtime_descriptor_invalid", details: { field: "memoryMiB", reason: "out-of-range" } });
    expect(reply.text).not.toContain(String(memoryMiB) + ",");
    expect(await env.artifacts.lookup(id, digest)).toBeUndefined();
    expect(rows(env)).toBe(0);
    expect(await stagingEntries(env)).toEqual([]);
  });

  test.each([["a string", "256"], ["a fraction", 192.5], ["null", null], ["an object", { mib: 256 }]])("%s is 422 memoryMiB invalid", async (_name, memoryMiB) => {
    env = await setup({ mode: "artifact-hosting", hosting: {} });
    const { id, token } = await createProject(env);
    const { reply } = await upload(env, id, token, withMemory(memoryMiB));
    expect(reply.status).toBe(422);
    expect(reply.json.error.details).toEqual({ field: "memoryMiB", reason: "invalid" });
  });
});

describe("an invalid descriptor", () => {
  const cases: Array<[string, unknown, string, string?]> = [
    ["has an unknown key", { ...DESCRIPTOR, resources: { memoryMiB: 4096 } }, "$"],
    ["has a CPU key", { ...DESCRIPTOR, cpuCount: 64 }, "$"],
    ["names a missing entry", { ...DESCRIPTOR, entry: "server/nope.mjs" }, "entry"],
    ["uses traversal in the entry", { ...DESCRIPTOR, entry: "../../etc/passwd.js" }, "entry"],
    ["has a bad port", { ...DESCRIPTOR, port: 70000 }, "port"],
    ["has a bad health path", { ...DESCRIPTOR, health: { path: "healthz?x=1" } }, "health.path"],
    ["declares a reserved env name", { ...DESCRIPTOR, env: { required: ["MANYFORGE_TOKEN"] } }, "env.required[0]"],
    ["declares PORT", { ...DESCRIPTOR, env: { optional: ["PORT"] } }, "env.optional[0]"],
    ["names an unknown runtime alias", { ...DESCRIPTOR, runtime: "node-22" }, "runtime"],
    ["names an image instead of an alias", { ...DESCRIPTOR, runtime: "oven/bun:latest" }, "runtime"],
    ["is not JSON", "{ nope", "$"],
    ["is not an object", "[1,2]", "$"],
  ];

  test.each(cases)("%s: 422 runtime_descriptor_invalid naming the field, echoing nothing, committing nothing", async (_name, descriptor, field) => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const files = dynamicSite(descriptor, { "zzz-after.txt": "after the descriptor in manifest order" });
    const { reply, digest } = await upload(env, id, token, files);
    expect(reply.status).toBe(422);
    expect(reply.json.error.code).toBe("runtime_descriptor_invalid");
    expect(reply.json.error.details.field).toBe(field);
    expect(typeof reply.json.error.details.reason).toBe("string");
    // no tenant value comes back
    for (const leaked of ["node-22", "oven/bun:latest", "MANYFORGE_TOKEN", "etc/passwd", "healthz?x=1", "resources", "memoryMiB"]) {
      expect(reply.text).not.toContain(leaked);
    }
    expect(await env.artifacts.lookup(id, digest)).toBeUndefined();
    expect(rows(env)).toBe(0);
    expect(await stagingEntries(env)).toEqual([]);
    const projectDirs = await readdir(join(env.storeRoot, "artifacts"));
    expect(projectDirs.includes(id) ? await readdir(join(env.storeRoot, "artifacts", id)) : []).toEqual([]);
    // the project is still usable, and the same files without the descriptor commit fine
    const { reply: fine } = await upload(env, id, token, STATIC_SITE);
    expect(fine.status).toBe(201);
  });

  test("a descriptor over 16 KiB is refused before it is read", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const big = JSON.stringify({ ...DESCRIPTOR, padding: "x".repeat(16 * 1024) });
    const { reply, digest } = await upload(env, id, token, dynamicSite(big));
    expect(reply.status).toBe(422);
    expect(reply.json.error).toMatchObject({ code: "runtime_descriptor_invalid", details: { field: "$", reason: "too-large" } });
    expect(await env.artifacts.lookup(id, digest)).toBeUndefined();
  });

  test("a dynamic artifact over 128 MiB is 413 artifact_too_large, and nothing is staged", async () => {
    env = await setup({
      mode: "artifact-hosting",
      limits: { maxEntries: 50, maxTotalBytes: 256 * 1024 * 1024, maxFileBytes: 200 * 1024 * 1024, maxPathBytes: 200 },
    });
    const { id, token } = await createProject(env);
    const files = { ...dynamicSite(), "assets/big.bin": new Uint8Array(128 * 1024 * 1024) } as unknown as Record<string, string>;
    const { reply, digest } = await upload(env, id, token, files);
    expect(reply.status).toBe(413);
    expect(reply.json.error).toMatchObject({ code: "artifact_too_large", details: { reason: "dynamic-artifact-too-large" } });
    expect(await env.artifacts.lookup(id, digest)).toBeUndefined();
    expect(await stagingEntries(env)).toEqual([]);
    // the same bytes without a descriptor are an ordinary static artifact and are not capped by this rule
    const { reply: asStatic } = await upload(env, id, token, { "assets/big.bin": files["assets/big.bin"] as string });
    expect(asStatic.status).toBe(201);
  }, 60_000);
});

describe("static-artifact-only mode", () => {
  test("refuses an artifact with a descriptor: 422 dynamic_hosting_disabled, nothing committed", async () => {
    env = await setup();
    const { id, token } = await createProject(env);
    const { reply, digest } = await upload(env, id, token, dynamicSite());
    expect(reply.status).toBe(422);
    expect(reply.json.error.code).toBe("dynamic_hosting_disabled");
    expect(await env.artifacts.lookup(id, digest)).toBeUndefined();
    expect(rows(env)).toBe(0);
    expect(await stagingEntries(env)).toEqual([]);
  });

  test("an invalid descriptor is refused the same way (the mode, not the content, is the reason)", async () => {
    env = await setup();
    const { id, token } = await createProject(env);
    const { reply } = await upload(env, id, token, dynamicSite({ nope: true }));
    expect(reply.json.error.code).toBe("dynamic_hosting_disabled");
  });

  test("static uploads are untouched: same digest, same response shape plus runtime:null", async () => {
    env = await setup();
    const { id, token } = await createProject(env);
    const { reply, digest } = await upload(env, id, token, STATIC_SITE);
    expect(reply.status).toBe(201);
    expect(reply.json).toEqual({ digest, created: true, fileCount: 2, totalBytes: expect.any(Number), runtime: null });
    expect(rows(env)).toBe(0);
  });

  test("the disabled mode still answers 503 static_mode_disabled before looking at the artifact", async () => {
    env = await setup({ mode: "disabled" });
    const { id, token } = await createProject(env);
    const { reply } = await upload(env, id, token, dynamicSite());
    expect(reply.status).toBe(503);
    expect(reply.json.error.code).toBe("static_mode_disabled");
  });
});

describe("/.manyforge/* is never served", () => {
  async function publishAndPreview(e: Env, id: string, token: string, digest: string) {
    const created = await api(e.server, `/v1/projects/${id}/previews`, token, "POST", { digest, ttlSeconds: 600 });
    expect(created.status).toBe(201);
    const accessUrl = new URL(created.json.accessUrl);
    const exchange = await call(e.server, accessUrl.host, `${accessUrl.pathname}${accessUrl.search}`);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    const published = await api(e.server, `/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest: null });
    expect(published.status).toBe(200);
    return { previewHost: accessUrl.host, cookie };
  }

  const PROBES = [
    "/.manyforge/runtime.json",
    "/.manyforge/runtime",
    "/.manyforge/",
    "/.manyforge",
    "/%2emanyforge/runtime.json",
    "/.manyforge/other.txt",
  ];

  test("a dynamic artifact is never served as files: without a hosting backend it can be neither previewed nor published", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const { digest } = await upload(env, id, token, dynamicSite(DESCRIPTOR, { ".manyforge/other.txt": "platform data" }));
    const preview = await api(env.server, `/v1/projects/${id}/previews`, token, "POST", { digest, ttlSeconds: 3600 });
    expect([preview.status, preview.json.error.code]).toEqual([503, "runtime_unavailable"]);
    const publish = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest: null });
    expect([publish.status, publish.json.error.code]).toEqual([503, "runtime_unavailable"]);
    // nothing was approved or published, so the host serves nothing at all
    for (const path of ["/", "/client/index.html", ...PROBES]) {
      const onSite = await call(env.server, siteHost(id), path);
      expect([path, onSite.status, onSite.text]).toEqual([path, 404, ""]);
    }
  });

  test("a static artifact with a .manyforge directory does not serve it either, and its 404.html does not stand in", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const { digest } = await upload(env, id, token, { ...STATIC_SITE, "404.html": "<h1>custom not found</h1>", ".manyforge/other.txt": "platform data" });
    const { previewHost, cookie } = await publishAndPreview(env, id, token, digest);
    for (const path of ["/.manyforge/other.txt", "/.manyforge/"]) {
      const onSite = await call(env.server, siteHost(id), path);
      expect([path, onSite.status, onSite.text]).toEqual([path, 404, ""]);
      const onPreview = await call(env.server, previewHost, path, { headers: { cookie } });
      expect([path, onPreview.status, onPreview.text]).toEqual([path, 404, ""]);
    }
    expect((await call(env.server, siteHost(id), "/nope")).text).toBe("<h1>custom not found</h1>"); // unchanged elsewhere
  });

  test("a file merely named like it elsewhere is ordinary content", async () => {
    env = await setup({ mode: "artifact-hosting" });
    const { id, token } = await createProject(env);
    const { digest } = await upload(env, id, token, { ...STATIC_SITE, "docs/.manyforge/x.txt": "ordinary", ".manyforge-notes.txt": "ordinary too" });
    await publishAndPreview(env, id, token, digest);
    expect((await call(env.server, siteHost(id), "/docs/.manyforge/x.txt")).text).toBe("ordinary");
    expect((await call(env.server, siteHost(id), "/.manyforge-notes.txt")).text).toBe("ordinary too");
  });
});

describe("the MCP upload path", () => {
  const b64 = (data: string) => Buffer.from(data).toString("base64");
  type Reply = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
  const tool = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as unknown as Reply;
  const ok = (reply: Reply) => {
    if (reply.isError) throw new Error(`tool failed: ${reply.content[0]?.text}`);
    return reply.structuredContent;
  };

  async function stage(files: Record<string, string>) {
    const session = await authorizedClient(env as Env);
    const projectId = ok(await tool(session.client, "create_project", {})).projectId as string;
    const uploadId = ok(await tool(session.client, "begin_upload", { project_id: projectId })).uploadId as string;
    for (const [path, content] of Object.entries(files)) {
      ok(await tool(session.client, "put_files", { upload_id: uploadId, files: [{ path, offset: 0, data_base64: b64(content), size: content.length, last: true }] }));
    }
    return { ...session, projectId, uploadId };
  }

  test("finish_upload returns the runtime summary for a dynamic artifact and null for a static one", async () => {
    env = await setup({ mode: "artifact-hosting", mcp: await testMcpConfig() });
    const dynamic = await stage(dynamicSite());
    const done = ok(await tool(dynamic.client, "finish_upload", { upload_id: dynamic.uploadId }));
    expect(done).toMatchObject({
      status: "committed",
      digest: encodeArtifactUpload(dynamicSite()).digest,
      runtime: { kind: "astro-ssr", runtime: "bun-1.4.5", entry: "server/entry.mjs", healthPath: "/healthz", env: { required: ["DATABASE_URL"], optional: ["SENTRY_DSN"] } },
    });
    expect(ok(await tool(dynamic.client, "finish_upload", { upload_id: dynamic.uploadId }))).toEqual(done); // repeating returns the same result

    const staticOne = await stage(STATIC_SITE);
    expect(ok(await tool(staticOne.client, "finish_upload", { upload_id: staticOne.uploadId })).runtime).toBeNull();
  });

  test("finish_upload reports a binary app, and names why a binary entry is refused", async () => {
    env = await setup({ mode: "artifact-hosting", mcp: await testMcpConfig() });
    const good = await stage(binarySite(ELF));
    expect(ok(await tool(good.client, "finish_upload", { upload_id: good.uploadId })).runtime).toMatchObject({ kind: "binary", runtime: "linux-x64-v1", entry: "server" });

    const script = await stage(binarySite("#!/bin/sh\n"));
    const reply = await tool(script.client, "finish_upload", { upload_id: script.uploadId });
    expect(reply.isError).toBe(true);
    const error = JSON.parse(reply.content[0]?.text as string).error;
    expect(error).toMatchObject({ status: 422, code: "runtime_descriptor_invalid" });
    expect(JSON.stringify(error)).toContain("not-elf");
    ok(await tool(script.client, "abort_upload", { upload_id: script.uploadId }));
  });

  test("an invalid descriptor is reported with its code and field, the staged files are kept, and nothing is committed", async () => {
    env = await setup({ mode: "artifact-hosting", mcp: await testMcpConfig() });
    const bad = await stage(dynamicSite({ ...DESCRIPTOR, port: 80 }));
    const reply = await tool(bad.client, "finish_upload", { upload_id: bad.uploadId });
    expect(reply.isError).toBe(true);
    const error = JSON.parse(reply.content[0]?.text as string).error;
    expect(error).toMatchObject({ kind: "api", status: 422, code: "runtime_descriptor_invalid" });
    expect(JSON.stringify(error)).toContain("port");
    expect(await env.artifacts.lookup(bad.projectId, encodeArtifactUpload(dynamicSite({ ...DESCRIPTOR, port: 80 })).digest)).toBeUndefined();
    expect(rows(env)).toBe(0);
    expect((await readdir(env.stagingRoot)).length).toBe(1); // kept so the agent can fix and finish again
    ok(await tool(bad.client, "abort_upload", { upload_id: bad.uploadId }));
  });

  test("in static-artifact-only mode the same upload is refused with dynamic_hosting_disabled", async () => {
    env = await setup({ mcp: await testMcpConfig() });
    const dynamic = await stage(dynamicSite());
    const reply = await tool(dynamic.client, "finish_upload", { upload_id: dynamic.uploadId });
    expect(reply.isError).toBe(true);
    expect(JSON.parse(reply.content[0]?.text as string).error).toMatchObject({ kind: "api", status: 422, code: "dynamic_hosting_disabled" });
    ok(await tool(dynamic.client, "abort_upload", { upload_id: dynamic.uploadId }));
  });
});
