import { createHash } from "node:crypto";
import { createGzip } from "node:zlib";
import { encodeUploadHead, type ArtifactManifest } from "@manyforge/artifacts";
import { ManyForgeClientError } from "./errors";
import type { ArtifactFileSource } from "./directory";

/** Uploads framed larger than this are gzipped: a proxy in front of the server may cap request bodies (Cloudflare: 100 MB). */
export const COMPRESS_ABOVE_BYTES = 64 * 1024 * 1024;

export type ArtifactUploadBody = {
  readonly body: ReadableStream<Uint8Array>;
  /** Exact request body length, to send as `Content-Length`; `undefined` when the body is gzipped (send `Content-Encoding: gzip`). */
  readonly contentLength: number | undefined;
  /**
   * Finishes the frame generator (closing the file handle it holds). Call it when the request is
   * over, however it ended: a response that arrives before the body is read leaves the stream
   * locked by the HTTP layer, where `cancel()` cannot reach it.
   */
  readonly dispose: () => Promise<void>;
};

/**
 * Frames `manifest` and its files as the upload body (see `encodeUploadHead` in
 * `@manyforge/artifacts`) as a pull-based stream: nothing is read until the HTTP layer asks, and
 * only the chunk in flight is in memory. Each file is checked against its manifest entry while it
 * streams (exact size, SHA-256); a mismatch errors the stream, which aborts the request so the
 * server publishes nothing, and `onError` receives the typed reason. With `compress`, a frame
 * above {@link COMPRESS_ABOVE_BYTES} is gzipped on the way, at the fastest level.
 */
export function artifactUploadBody(
  manifest: ArtifactManifest,
  source: ArtifactFileSource,
  onError: (error: unknown) => void,
  compress = true,
): ArtifactUploadBody {
  const { head, contentLength } = encodeUploadHead(manifest);
  const gzip = compress && contentLength > COMPRESS_ABOVE_BYTES;

  async function* frames(): AsyncGenerator<Uint8Array> {
    yield head;
    for (const entry of manifest.entries) {
      const hash = createHash("sha256");
      let received = 0;
      for await (const chunk of source(entry)) {
        if (!(chunk instanceof Uint8Array)) {
          throw new ManyForgeClientError("file_changed", `file source yielded a non-byte chunk: ${entry.path}`);
        }
        received += chunk.byteLength;
        if (received > entry.size) {
          throw new ManyForgeClientError("file_changed", `file is larger than its manifest entry: ${entry.path}`);
        }
        hash.update(chunk);
        yield chunk;
      }
      if (received !== entry.size || hash.digest("hex") !== entry.sha256) {
        throw new ManyForgeClientError("file_changed", `file does not match its manifest entry: ${entry.path}`);
      }
    }
  }

  const iterator = gzip ? gzipped(frames()) : frames();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        onError(error);
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined); // runs the file source's `finally` and closes its handle
    },
  });
  return { body, contentLength: gzip ? undefined : contentLength, dispose: async () => void (await iterator.return(undefined)) };
}

/** `source` as one gzip stream, reading it only as fast as the result is read. */
async function* gzipped(source: AsyncGenerator<Uint8Array>): AsyncGenerator<Uint8Array> {
  const gzip = createGzip({ level: 1, chunkSize: 64 * 1024 });
  let out: Buffer[] = [];
  gzip.on("data", (chunk: Buffer) => out.push(chunk));
  gzip.on("error", () => undefined); // every wait below observes it
  const step = (run: (done: (error?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => {
      const done = (error?: Error | null) => {
        gzip.removeListener("error", done);
        if (error) reject(error);
        else resolve();
      };
      gzip.once("error", done);
      run(done);
    });
  function* drain(): Generator<Uint8Array> {
    const chunks = out;
    out = [];
    yield* chunks;
  }
  try {
    for await (const chunk of source) {
      if (chunk.byteLength === 0) continue;
      await step((done) => gzip.write(chunk, done));
      yield* drain();
    }
    await step((done) => {
      gzip.once("end", () => done());
      gzip.end();
    });
    yield* drain();
  } finally {
    gzip.destroy();
  }
}
