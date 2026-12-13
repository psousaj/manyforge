/**
 * An in-process S3-compatible server for TESTS ONLY (exported as `@manyforge/artifacts/test-support`,
 * never imported by production code). It speaks the subset the object store uses: path-style
 * `GET`/`HEAD`/`PUT`/`DELETE` of single objects with presigned (query-string SigV4) requests, whose
 * signature it really verifies, so a wrong secret or access key is a 403 like on a real server.
 * `If-None-Match: *` makes `PUT` conditional (412 when the key exists), as on R2 and S3.
 *
 * Failure injection (`failNext`, `hangNext`, `latencyMs`, `objects`) lets tests simulate outages,
 * stalls and a tampered bucket. ETags are the MD5 of the body, like single-part uploads on R2, or
 * opaque (`etag: "opaque"`) to exercise the read-back verification.
 */
import { createHash, createHmac } from "node:crypto";

export interface FakeS3Options {
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly etag?: "md5" | "opaque";
}

export interface FakeS3Object {
  bytes: Uint8Array;
  etag: string;
}

export interface FakeS3 {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Live objects by key; tests may read, replace (tamper) or delete entries directly. */
  readonly objects: Map<string, FakeS3Object>;
  /** Every request seen, in order (`method key status`), for asserting on traffic. */
  readonly requests: string[];
  /** Answers the next `count` requests with `status` and no effect. */
  failNext(count: number, status?: number): void;
  /** Accepts the next `count` requests and never answers them (until `stop`). */
  hangNext(count: number): void;
  /** Delays every response. */
  latencyMs: number;
  /** Replaces the stored bytes of `key` with `bytes` of the same length, keeping the old ETag. */
  tamper(key: string, bytes: Uint8Array): void;
  put(key: string, bytes: Uint8Array): void;
  stop(): Promise<void>;
}

const sha256hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Uint8Array, data: string) => createHmac("sha256", key).update(data).digest();

function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Verifies the query-string SigV4 signature the way S3 does for presigned URLs. */
function signatureValid(request: Request, url: URL, accessKeyId: string, secret: string): boolean {
  const params = url.searchParams;
  const credential = params.get("X-Amz-Credential");
  const signature = params.get("X-Amz-Signature");
  const date = params.get("X-Amz-Date");
  const expires = Number(params.get("X-Amz-Expires"));
  const signedHeaders = params.get("X-Amz-SignedHeaders");
  if (!credential || !signature || !date || !signedHeaders || !Number.isFinite(expires)) return false;
  const [keyId, day, region, service, terminator] = credential.split("/");
  if (keyId !== accessKeyId || terminator !== "aws4_request" || service !== "s3" || !day || !region) return false;
  const issued = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
  if (!Number.isFinite(issued) || Date.now() > issued + expires * 1000) return false;
  const query = [...params.entries()]
    .filter(([name]) => name !== "X-Amz-Signature")
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const headers = signedHeaders
    .split(";")
    .map((name) => `${name}:${(name === "host" ? url.host : request.headers.get(name) ?? "").trim()}\n`)
    .join("");
  const canonical = [request.method, url.pathname, query, headers, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), service), "aws4_request");
  const expected = createHmac("sha256", key).update(toSign).digest("hex");
  return expected === signature;
}

export function startFakeS3(options: FakeS3Options): FakeS3 {
  const objects = new Map<string, FakeS3Object>();
  const requests: string[] = [];
  const etagFor = (bytes: Uint8Array) =>
    options.etag === "opaque" ? `opaque-${sha256hex(bytes).slice(0, 16)}` : createHash("md5").update(bytes).digest("hex");
  let failures = 0;
  let failStatus = 503;
  let hangs = 0;
  const pending: Array<() => void> = [];
  const state = { latencyMs: 0 };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 1024 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      const prefix = `/${options.bucket}/`;
      const key = url.pathname.startsWith(prefix) ? decodeURIComponent(url.pathname.slice(prefix.length)) : "";
      const log = (status: number) => requests.push(`${request.method} ${key} ${status}`);
      if (hangs > 0) {
        hangs--;
        await new Promise<void>((resolve) => pending.push(resolve));
        return new Response(null, { status: 503 });
      }
      if (state.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, state.latencyMs));
      if (failures > 0) {
        failures--;
        log(failStatus);
        return new Response(null, { status: failStatus });
      }
      if (!signatureValid(request, url, options.accessKeyId, options.secretAccessKey)) {
        log(403);
        return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
      }
      if (key === "") {
        log(404);
        return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
      }
      const existing = objects.get(key);
      switch (request.method) {
        case "PUT": {
          const bytes = new Uint8Array(await request.arrayBuffer());
          if (existing !== undefined && request.headers.get("if-none-match") === "*") {
            log(412);
            return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
          }
          const etag = etagFor(bytes);
          objects.set(key, { bytes, etag });
          log(200);
          return new Response(null, { status: 200, headers: { ETag: `"${etag}"` } });
        }
        case "DELETE":
          objects.delete(key);
          log(204);
          return new Response(null, { status: 204 });
        case "HEAD":
        case "GET": {
          if (existing === undefined) {
            log(404);
            return new Response(request.method === "HEAD" ? null : "<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
          }
          log(200);
          const headers = { ETag: `"${existing.etag}"`, "Content-Length": String(existing.bytes.byteLength) };
          return new Response(request.method === "HEAD" ? null : existing.bytes, { status: 200, headers });
        }
        default:
          log(405);
          return new Response(null, { status: 405 });
      }
    },
  });

  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    bucket: options.bucket,
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    objects,
    requests,
    failNext(count, status = 503) {
      failures = count;
      failStatus = status;
    },
    hangNext(count) {
      hangs = count;
    },
    get latencyMs() {
      return state.latencyMs;
    },
    set latencyMs(value: number) {
      state.latencyMs = value;
    },
    tamper(key, bytes) {
      const existing = objects.get(key);
      if (existing === undefined) throw new Error("no such object");
      objects.set(key, { bytes, etag: existing.etag });
    },
    put(key, bytes) {
      objects.set(key, { bytes, etag: etagFor(bytes) });
    },
    async stop() {
      for (const release of pending) release();
      await server.stop(true);
    },
  };
}
