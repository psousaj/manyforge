import type { ArtifactEntry, ArtifactFileInput } from "@manyforge/artifacts";

export class UploadTimeoutError extends Error {
  override readonly name = "UploadTimeoutError";
}
/** The client closed the connection (the request's own signal aborted) before the upload finished. */
export class UploadAbortedError extends Error {
  override readonly name = "UploadAbortedError";
}

/**
 * An abort signal that fires after `ms` and whose timer is released by `clear()` (no lingering
 * timers). `abort(reason)` ends it early; its reason is what pending reads and the artifact store
 * observe.
 */
export function deadline(ms: number): {
  readonly signal: AbortSignal;
  readonly abort: (reason: Error) => void;
  readonly clear: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new UploadTimeoutError("deadline exceeded")), ms);
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    clear: () => clearTimeout(timer),
  };
}
export class TruncatedBodyError extends Error {
  override readonly name = "TruncatedBodyError";
}
export class TrailingBytesError extends Error {
  override readonly name = "TrailingBytesError";
}

/**
 * Pull-based reader over a request body with a hard deadline. It holds at most one network chunk
 * in memory, never the whole body, and every read races the deadline so a client that stops
 * sending cannot pin an upload slot (the artifact store cannot interrupt a silent source itself).
 */
export class BoundedBodyReader {
  readonly #reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
    cancel(): Promise<void>;
  };
  readonly #signal: AbortSignal;
  #pending: Uint8Array | undefined;

  constructor(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
    this.#reader = stream.getReader();
    this.#signal = signal;
  }

  /**
   * One read, or the deadline, whichever comes first. The listener is per read and removed after it: racing every read
   * against one long-lived promise keeps every chunk reachable until the upload ends.
   */
  #read(): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
    const signal = this.#signal;
    return new Promise((resolve, reject) => {
      const fail = () =>
        reject(signal.reason instanceof Error ? signal.reason : new UploadTimeoutError("upload deadline exceeded"));
      if (signal.aborted) return fail();
      signal.addEventListener("abort", fail, { once: true });
      this.#reader.read().then(
        (result) => {
          signal.removeEventListener("abort", fail);
          resolve(result);
        },
        (error) => {
          signal.removeEventListener("abort", fail);
          reject(error);
        },
      );
    });
  }

  /** Up to `max` bytes (at least 1), or `undefined` at end of stream. */
  async next(max: number): Promise<Uint8Array | undefined> {
    if (this.#pending === undefined) {
      for (;;) {
        const result = await this.#read();
        if (result.done) return undefined;
        if (!(result.value instanceof Uint8Array)) throw new TypeError("request body yielded a non-byte chunk");
        if (result.value.byteLength > 0) {
          this.#pending = result.value;
          break;
        }
      }
    }
    const chunk = this.#pending;
    if (chunk.byteLength <= max) {
      this.#pending = undefined;
      return chunk;
    }
    this.#pending = chunk.subarray(max);
    return chunk.subarray(0, max);
  }

  /** Exactly `length` bytes, buffered; callers bound `length` first. */
  async readExact(length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const chunk = await this.next(length - filled);
      if (!chunk) throw new TruncatedBodyError("body ended early");
      out.set(chunk, filled);
      filled += chunk.byteLength;
    }
    return out;
  }

  /** Throws unless the stream is exhausted. */
  async expectEnd(): Promise<void> {
    if (this.#pending !== undefined || (await this.next(1)) !== undefined) {
      throw new TrailingBytesError("body has bytes beyond the declared length");
    }
  }

  async cancel(): Promise<void> {
    try {
      await this.#reader.cancel();
    } catch {
      // already closed or errored; nothing to release
    }
  }
}

/**
 * Presents the framed file section of an upload as the store's `files` input: one entry per
 * manifest entry in canonical order, each streaming exactly `size` bytes from the body. After the
 * last file has been consumed (and verified by the store), the generator asserts the body has no
 * trailing bytes, which fails the commit before anything is published.
 */
export async function* framedFiles(
  reader: BoundedBodyReader,
  entries: readonly ArtifactEntry[],
): AsyncGenerator<ArtifactFileInput> {
  for (const entry of entries) {
    yield { path: entry.path, chunks: fileChunks(reader, entry.size) };
  }
  await reader.expectEnd();
}

async function* fileChunks(reader: BoundedBodyReader, size: number): AsyncGenerator<Uint8Array> {
  let remaining = size;
  while (remaining > 0) {
    const chunk = await reader.next(remaining);
    if (!chunk) throw new TruncatedBodyError("body ended early");
    remaining -= chunk.byteLength;
    yield chunk;
  }
}
