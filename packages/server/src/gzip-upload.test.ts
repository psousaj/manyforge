import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { crc32, createGzip, deflateRawSync, gzipSync } from "node:zlib";
import { gunzipBody } from "./gzip-body";
import { call, createProject, MGMT, setup, type Env } from "./test-support";
import { BoundedBodyReader } from "./upload";
import { ARTIFACT_UPLOAD_CONTENT_TYPE } from "./upload-format";

const enc = new TextEncoder();
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const FILES = [enc.encode("<h1>a</h1>"), enc.encode("hello ".repeat(2_000))];
const MANIFEST = { version: 1, entries: ["a.html", "b.txt"].map((path, i) => ({ path, size: (FILES[i] as Uint8Array).length, sha256: sha(FILES[i] as Uint8Array) })) };

/** The framed upload, with `manifest` declaring whatever it declares and `content` following it. */
function framed(manifest: unknown = MANIFEST, content: Uint8Array = Buffer.concat(FILES)): Buffer {
  const json = enc.encode(JSON.stringify(manifest));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(json.length);
  return Buffer.concat([head, json, content]);
}

/** A gzip member around a ready-made deflate stream, for headers and streams `gzipSync` does not produce. */
function member(deflated: Uint8Array, content: Uint8Array, flags = 0, extra: Uint8Array = new Uint8Array(0)): Buffer {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(content) >>> 0, 0);
  trailer.writeUInt32LE(content.length, 4);
  return Buffer.concat([Buffer.from([0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3]), extra, deflated, trailer]);
}

/** `head` followed by `megabytes` MiB of zeros, gzipped without ever holding them. */
async function bomb(head: Uint8Array, megabytes: number): Promise<Buffer> {
  const gzip = createGzip({ level: 9 });
  const out: Buffer[] = [];
  gzip.on("data", (chunk: Buffer) => out.push(chunk));
  const ended = new Promise((resolve) => gzip.once("end", resolve));
  const zeros = Buffer.alloc(1024 * 1024);
  gzip.write(head);
  for (let i = 0; i < megabytes; i++) await new Promise<void>((resolve) => gzip.write(zeros, () => resolve()));
  gzip.end();
  await ended;
  return Buffer.concat(out);
}

let env: Env;
let project: { id: string; token: string };

async function start(tuning: Parameters<typeof setup>[0] = {}): Promise<void> {
  env = await setup(tuning);
  project = await createProject(env);
}
beforeEach(() => start());
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

const send = (body: Uint8Array | ReadableStream<Uint8Array>, headers: Record<string, string> = { "content-encoding": "gzip" }, signal?: AbortSignal) =>
  call(env.server, MGMT, `/v1/projects/${project.id}/artifacts`, {
    method: "POST",
    token: project.token,
    body,
    headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, ...headers },
    duplex: "half",
    ...(signal === undefined ? {} : { signal }),
  });

async function expectNothingStored(): Promise<void> {
  expect(await readdir(join(env.storeRoot, ".staging"))).toEqual([]);
  expect(await readdir(join(env.storeRoot, "artifacts"))).toEqual([]);
}

describe("gzip artifact uploads", () => {
  test("commits the same artifact as an identity upload, chunked or with the compressed length", async () => {
    const zipped = gzipSync(framed(), { level: 1 });
    const chunked = await send(zipped);
    expect(chunked.status).toBe(201);
    const sized = await send(zipped, { "content-encoding": "GZip", "content-length": String(zipped.length) });
    expect(sized.status).toBe(200);
    expect(sized.json.digest).toBe(chunked.json.digest);
    const identity = await send(framed(), { "content-encoding": "identity", "content-length": String(framed().length) });
    expect(identity.status).toBe(200);
    expect(identity.json.digest).toBe(chunked.json.digest);
  });

  test("accepts the optional header fields of RFC 1952, arriving a byte at a time", async () => {
    const content = framed();
    const extra = Buffer.concat([Buffer.from([2, 0, 7, 7]), Buffer.from("site.bin\0"), Buffer.from("a comment\0"), Buffer.from([9, 9])]);
    const body = member(deflateRawSync(content), content, 0x1e, extra);
    let at = 0;
    const trickle = new ReadableStream<Uint8Array>({
      pull(c) {
        const step = at < 60 ? 1 : 500;
        c.enqueue(body.subarray(at, (at += step)));
        if (at >= body.length) c.close();
      },
    });
    expect((await send(trickle)).status).toBe(201);
  });

  test("without Content-Encoding the length rules are unchanged", async () => {
    const body = framed();
    expect((await send(body, {})).json.error.code).toBe("length_required");
    expect((await send(body, { "content-encoding": "identity" })).json.error.code).toBe("length_required");
    expect((await send(body, { "content-length": String(body.length - 1) })).json.error.code).toBe("length_mismatch");
    await expectNothingStored();
  });

  test("refuses every other encoding with 415", async () => {
    for (const encoding of ["br", "deflate", "x-gzip", "gzip, gzip", "gzip, br"]) {
      const reply = await send(gzipSync(framed()), { "content-encoding": encoding, "content-length": "100" });
      expect([encoding, reply.status, reply.json.error.code]).toEqual([encoding, 415, "unsupported_content_encoding"]);
    }
  });

  const good = gzipSync(framed());
  const content = framed();
  const flip = (at: number) => {
    const copy = Buffer.from(good);
    copy[at] = (copy[at] as number) ^ 0xff;
    return copy;
  };
  test.each<[string, Buffer, string]>([
    ["is not gzip", framed(), "invalid_gzip"],
    ["has a reserved flag", flip(3), "invalid_gzip"],
    ["has a damaged deflate stream", Buffer.concat([good.subarray(0, 10), Buffer.from([0xff, 0xff, 0xff, 0xff]), good.subarray(14)]), "invalid_gzip"],
    ["has a wrong CRC", flip(good.length - 8), "invalid_gzip"],
    ["has a wrong length", flip(good.length - 4), "invalid_gzip"],
    ["is followed by junk", Buffer.concat([good, Buffer.from("junk")]), "invalid_gzip"],
    ["is followed by a lot of junk", Buffer.concat([good, randomBytes(20_000)]), "invalid_gzip"],
    ["is followed by zero padding", Buffer.concat([good, Buffer.alloc(512)]), "invalid_gzip"],
    ["is followed by an empty member", Buffer.concat([good, gzipSync(Buffer.alloc(0))]), "invalid_gzip"],
    ["is followed by a second member", Buffer.concat([good, gzipSync("more")]), "invalid_gzip"],
    ["follows an empty member", Buffer.concat([gzipSync(Buffer.alloc(0)), good]), "invalid_gzip"],
    ["is empty", Buffer.alloc(0), "truncated_body"],
    ["stops inside the header", good.subarray(0, 6), "truncated_body"],
    ["stops inside the deflate stream", good.subarray(0, good.length - 20), "invalid_gzip"],
    ["stops inside the trailer", good.subarray(0, good.length - 3), "invalid_gzip"],
    ["holds fewer bytes than declared", gzipSync(content.subarray(0, content.length - 3)), "truncated_body"],
    ["holds more bytes than declared", gzipSync(Buffer.concat([content, Buffer.from("x")])), "trailing_bytes"],
  ])("a body that %s is refused and commits nothing", async (_name, body, code) => {
    const reply = await send(body);
    expect([reply.status, reply.json.error.code]).toEqual([400, code]);
    await expectNothingStored();
  });

  test("a bomb behind a small manifest is refused after reading very little of it", async () => {
    const tiny = { version: 1, entries: [{ path: "a", size: 4, sha256: sha(new Uint8Array(4)) }] };
    const body = await bomb(framed(tiny, new Uint8Array(0)), 512);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          c.enqueue(body.subarray(pulled, (pulled += 4096)));
          if (pulled >= body.length) c.close();
        },
      },
      { highWaterMark: 0 },
    );
    const reply = await send(stream);
    expect([reply.status, reply.json.error.code]).toEqual([400, "trailing_bytes"]);
    expect(body.length).toBeGreaterThan(400_000);
    expect(pulled).toBeLessThan(64 * 1024);
    await expectNothingStored();
  });

  test("decompression holds a bounded amount however compressible the body is", async () => {
    const body = await bomb(new Uint8Array(0), 512);
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    let peak = 0;
    let total = 0;
    // The whole body is one network chunk: what bounds memory is how it is fed to zlib.
    const source = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(body), c.close()) });
    const reader = new BoundedBodyReader(gunzipBody(new BoundedBodyReader(source, new AbortController().signal), body.length), new AbortController().signal);
    for (let i = 0; ; i++) {
      const chunk = await reader.next(64 * 1024);
      if (chunk === undefined) break;
      total += chunk.byteLength;
      if (i % 64 === 0) peak = Math.max(peak, process.memoryUsage().rss - before);
    }
    expect(total).toBe(512 * 1024 * 1024);
    expect(peak).toBeLessThan(200 * 1024 * 1024);
  }, 60_000);

  test("caps the compressed bytes, declared or not", async () => {
    const cap = env.server.maxRequestBodyBytes;
    const declared = await send(gzipSync(framed()), { "content-encoding": "gzip", "content-length": String(cap + 1) });
    expect([declared.status, declared.json.error.code]).toEqual([413, "payload_too_large"]);
    // Empty stored blocks: compressed bytes that inflate to nothing, so only this cap stops them.
    const blocks = Buffer.alloc(cap + 10_000, Buffer.from([0, 0, 0, 0xff, 0xff]));
    const endless = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), blocks]);
    const chunked = await send(endless);
    expect([chunked.status, chunked.json.error.code]).toEqual([413, "payload_too_large"]);
    const bad = await send(gzipSync(framed()), { "content-encoding": "gzip", "content-length": "12abc" });
    expect([bad.status, bad.json.error.code]).toEqual([400, "invalid_request"]);
    await expectNothingStored();
  });

  test("a disconnect or a stalled client ends the upload and frees its slot", async () => {
    await env.cleanup();
    await start({ uploadTimeoutMs: 400, maxConcurrentUploadsPerProject: 1 });
    const body = gzipSync(framed());
    let cancelled = 0;
    const stalled = () =>
      new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(body.subarray(0, body.length - 20)),
        pull: () => new Promise<void>(() => undefined),
        cancel: () => void cancelled++,
      });

    const client = new AbortController();
    const first = send(stalled(), undefined, client.signal);
    await Bun.sleep(40);
    expect((await send(body)).status).toBe(429);
    client.abort();
    const aborted = await first;
    expect([aborted.status, aborted.json.error.code]).toEqual([400, "upload_aborted"]);
    await expectNothingStored();

    const expired = await send(stalled());
    expect([expired.status, expired.json.error.code]).toEqual([408, "upload_timeout"]);
    expect(cancelled).toBeGreaterThan(0);
    await expectNothingStored();
    expect((await send(body)).status).toBe(201);
  });
});
