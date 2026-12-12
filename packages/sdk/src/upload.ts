import { createHash } from "node:crypto";
import { encodeUploadHead, type ArtifactManifest } from "@manyforge/artifacts";
import { ManyForgeClientError } from "./errors";
import type { ArtifactFileSource } from "./directory";

export type ArtifactUploadBody = {
  readonly body: ReadableStream<Uint8Array>;
  /** Exact request body length; send as `Content-Length`. */
  readonly contentLength: number;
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
 * server publishes nothing, and `onError` receives the typed reason.
 */
export function artifactUploadBody(
  manifest: ArtifactManifest,
  source: ArtifactFileSource,
  onError: (error: unknown) => void,
): ArtifactUploadBody {
  const { head, contentLength } = encodeUploadHead(manifest);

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

  const iterator = frames();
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
  return { body, contentLength, dispose: async () => void (await iterator.return(undefined)) };
}
