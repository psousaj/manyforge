import { crc32, createInflateRaw } from "node:zlib";
import { ApiError } from "./errors";
import type { BoundedBodyReader } from "./upload";

/**
 * Compressed bytes handed to zlib at a time. Deflate expands at most about 1032:1, so one slice yields about 4 MiB and
 * that bounds what is held in memory. A large write is inflated whole, however slowly its output is read.
 */
const SLICE_BYTES = 4096;
/** The longest file name or comment a gzip header may carry. */
const HEADER_FIELD_MAX = 1024;

const invalid = () => new ApiError(400, "invalid_gzip", "the body is not one valid gzip stream");

/** Reads past one member header (RFC 1952). */
async function skipHeader(body: BoundedBodyReader): Promise<void> {
  const fixed = await body.readExact(10);
  const flags = fixed[3] as number;
  if (fixed[0] !== 0x1f || fixed[1] !== 0x8b || fixed[2] !== 8 || (flags & 0xe0) !== 0) throw invalid();
  if (flags & 0x04) {
    const length = await body.readExact(2);
    await body.readExact((length[0] as number) | ((length[1] as number) << 8));
  }
  for (const flag of [0x08, 0x10]) {
    if ((flags & flag) === 0) continue;
    let at = 0;
    while ((await body.readExact(1))[0] !== 0) if (++at > HEADER_FIELD_MAX) throw invalid();
  }
  if (flags & 0x02) await body.readExact(2);
}

/**
 * The content of exactly one gzip member. Raw inflate reports how many bytes the deflate stream took, so anything after
 * its 8 byte trailer (junk, padding, a second member) is refused; `createGunzip` silently accepts some of those.
 */
async function* inflated(body: BoundedBodyReader, maxBytes: number): AsyncGenerator<Uint8Array> {
  await skipHeader(body);
  const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
  let out: Buffer[] = [];
  inflate.on("data", (chunk: Buffer) => out.push(chunk));
  inflate.on("error", () => undefined); // every wait below observes it; never an unhandled `error` event
  // A failed write does not always call back, so each wait also ends on `error`.
  const step = (run: (done: (error?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => {
      const done = (error?: Error | null) => {
        inflate.removeListener("error", done);
        if (error) reject(invalid());
        else resolve();
      };
      inflate.once("error", done);
      run(done);
    });

  let fed = 0;
  let crc = 0;
  let size = 0;
  let tail = Buffer.alloc(0);
  function* drain(): Generator<Uint8Array> {
    const chunks = out;
    out = [];
    for (const chunk of chunks) {
      crc = crc32(chunk, crc);
      size += chunk.byteLength;
      yield chunk;
    }
  }
  try {
    for (;;) {
      const slice = await body.next(SLICE_BYTES);
      if (slice === undefined) break;
      fed += slice.byteLength;
      if (fed > maxBytes) throw new ApiError(413, "payload_too_large", "the upload exceeds the size limit");
      tail = Buffer.concat([tail, slice]).subarray(-8);
      await step((done) => inflate.write(slice, done));
      // More than a trailer beyond the end of the deflate stream: no need to read the rest.
      if (fed - inflate.bytesWritten > 8) throw invalid();
      yield* drain();
    }
    if (!inflate.readableEnded) {
      await step((done) => {
        inflate.once("end", () => done());
        inflate.end();
      });
    }
    yield* drain();
    if (fed - inflate.bytesWritten !== 8 || tail.readUInt32LE(0) !== crc >>> 0 || tail.readUInt32LE(4) !== size % 2 ** 32) throw invalid();
  } finally {
    inflate.destroy();
  }
}

/**
 * The decompressed view of a gzip request body, pulled only as fast as it is read. `body` reads the compressed bytes, so
 * the upload deadline and a client abort apply to every read; `maxBytes` caps the compressed size.
 */
export function gunzipBody(body: BoundedBodyReader, maxBytes: number): ReadableStream<Uint8Array> {
  const chunks = inflated(body, maxBytes);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() {
        await chunks.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}
