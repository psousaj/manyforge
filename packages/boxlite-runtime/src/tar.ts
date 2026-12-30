import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { join } from "node:path";
import { ArtifactManifestError, validateArtifactPath } from "@manyforge/artifacts";
import { createStagingDirectory } from "./transfer";

/**
 * Why delivering an artifact into a sandbox failed. Messages are fixed strings derived from the code only:
 * paths, file names and guest output are tenant-controlled and never appear in them. `index` locates the
 * offending file of the input list; `cause` carries the underlying `SandboxError` or I/O error (operator use).
 */
export type ArtifactDeliveryErrorCode =
  | "invalid_input"
  | "invalid_path"
  | "path_too_long"
  | "duplicate_path"
  | "path_conflict"
  | "too_many_entries"
  | "too_large"
  | "content_mismatch"
  | "source_unavailable"
  | "staging_failed"
  | "invalid_target"
  | "copy_failed"
  | "extract_failed"
  | "extract_timeout"
  | "cancelled";

const DELIVERY_MESSAGES: Readonly<Record<ArtifactDeliveryErrorCode, string>> = {
  invalid_input: "invalid artifact file list",
  invalid_path: "artifact path is not a canonical relative path",
  path_too_long: "artifact path exceeds the limit",
  duplicate_path: "artifact has a duplicate path",
  path_conflict: "artifact has a path that is both a file and a directory",
  too_many_entries: "artifact has too many entries",
  too_large: "artifact exceeds the size limit",
  content_mismatch: "artifact file content does not match its declared size or digest",
  source_unavailable: "artifact file content could not be read",
  staging_failed: "artifact could not be written to private staging",
  invalid_target: "invalid extraction directory",
  copy_failed: "artifact could not be copied into the sandbox",
  extract_failed: "artifact could not be unpacked in the sandbox",
  extract_timeout: "unpacking the artifact in the sandbox timed out",
  cancelled: "artifact delivery cancelled",
};

export class ArtifactDeliveryError extends Error {
  readonly code: ArtifactDeliveryErrorCode;
  readonly index: number | undefined;

  constructor(code: ArtifactDeliveryErrorCode, options?: { readonly index?: number; readonly cause?: unknown }) {
    super(
      options?.index === undefined ? DELIVERY_MESSAGES[code] : `${DELIVERY_MESSAGES[code]} (file ${options.index})`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ArtifactDeliveryError";
    this.code = code;
    this.index = options?.index;
  }
}

export type TarContent = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;

/** One file of an already verified artifact. The writer re-checks `size` and `sha256` over the bytes it streams. */
export type TarFileInput = {
  /** Relative, `/`-separated, canonical path (the rules of `validateArtifactPath`). */
  readonly path: string;
  readonly size: number;
  /** Lowercase hex SHA-256 of the file bytes. */
  readonly sha256: string;
  /** Gets mode 0755 in the guest instead of 0644. Set only for the program the sandbox runs directly. */
  readonly executable?: boolean;
  open(): TarContent | Promise<TarContent>;
};

/** Caller-owned bounds; none is defaulted here. */
export type TarLimits = {
  /** Most files (and, separately, most implied directories). */
  readonly maxEntries: number;
  /** Most bytes of file content in total. */
  readonly maxTotalBytes: number;
  /** Longest path in UTF-8 bytes. */
  readonly maxPathBytes: number;
};

export type StagedTar = {
  readonly directory: string;
  /** Regular file (mode 0600) in a private (0700) staging directory. */
  readonly path: string;
  readonly bytes: number;
  /** Lowercase hex SHA-256 of the whole tar: pass it as `expectedSha256` to `copyIn`. */
  readonly sha256: string;
  readonly files: number;
  readonly directories: number;
  dispose(): Promise<void>;
};

const BLOCK = 512;
const MAX_OCTAL_SIZE = 0o77777777777; // 11 octal digits: the largest size the ustar size field holds
const SHA256_HEX = /^[0-9a-f]{64}$/;
const NAME_BYTES = 100;
const FLUSH_BYTES = 256 * 1024;
const FILE_MODE = 0o644;
const EXECUTABLE_MODE = 0o755;
const DIRECTORY_MODE = 0o755;
const FIXED_MTIME = 0;

type Planned = {
  readonly kind: "file" | "dir";
  readonly path: string;
  readonly bytes: Buffer;
  readonly file: TarFileInput | undefined;
  readonly index: number | undefined;
};

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function octal(target: Buffer, offset: number, width: number, value: number): void {
  target.write(`${value.toString(8).padStart(width - 1, "0")}\0`, offset, "latin1");
}

function ustarHeader(name: Buffer, mode: number, size: number, typeflag: string): Buffer {
  const block = Buffer.alloc(BLOCK);
  name.copy(block, 0, 0, NAME_BYTES);
  octal(block, 100, 8, mode);
  octal(block, 108, 8, 0); // uid
  octal(block, 116, 8, 0); // gid
  octal(block, 124, 12, size);
  octal(block, 136, 12, FIXED_MTIME);
  block.fill(0x20, 148, 156); // checksum field counts as spaces
  block.write(typeflag, 156, "latin1");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  octal(block, 329, 8, 0); // devmajor
  octal(block, 337, 8, 0); // devminor
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

/** `<len> path=<value>\n` where `len` counts the whole record including its own digits. */
function paxRecord(key: string, value: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(` ${key}=`, "utf8"), value, Buffer.from("\n")]);
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return Buffer.concat([Buffer.from(String(length), "latin1"), body]);
}

/** The first at most 100 bytes of `bytes` that end on a character boundary (for ustar readers that ignore PAX). */
function truncateName(text: string): Buffer {
  let out = "";
  let size = 0;
  for (const char of text) {
    const next = Buffer.byteLength(char);
    if (size + next > NAME_BYTES) break;
    out += char;
    size += next;
  }
  return Buffer.from(out, "utf8");
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

class TarSink {
  private readonly hash = createHash("sha256");
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  written = 0;

  constructor(private readonly handle: fs.FileHandle) {}

  async write(chunk: Uint8Array): Promise<void> {
    const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.hash.update(view);
    this.written += view.length;
    if (view.length >= FLUSH_BYTES) {
      // Large chunks go straight through, so a source that reuses its buffer cannot alter bytes still queued.
      await this.flush();
      await this.writeAll(view);
      return;
    }
    this.pending.push(Buffer.from(view)); // a copy: the source may reuse its buffer after yielding
    this.pendingBytes += view.length;
    if (this.pendingBytes >= FLUSH_BYTES) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.pendingBytes === 0) return;
    const data = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    await this.writeAll(data);
  }

  private async writeAll(data: Buffer): Promise<void> {
    try {
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await this.handle.write(data, offset, data.length - offset);
        offset += bytesWritten;
      }
    } catch (error) {
      throw new ArtifactDeliveryError("staging_failed", { cause: error });
    }
  }

  digest(): string {
    return this.hash.digest("hex");
  }
}

function plan(files: readonly TarFileInput[], limits: TarLimits): { entries: Planned[]; directories: number } {
  if (
    typeof limits !== "object" ||
    limits === null ||
    !isPositiveInt(limits.maxEntries) ||
    !isPositiveInt(limits.maxTotalBytes) ||
    !isPositiveInt(limits.maxPathBytes)
  ) {
    throw new ArtifactDeliveryError("invalid_input");
  }
  if (!Array.isArray(files) || files.length === 0) throw new ArtifactDeliveryError("invalid_input");
  if (files.length > limits.maxEntries) throw new ArtifactDeliveryError("too_many_entries");

  const pathLimits = {
    maxEntries: limits.maxEntries,
    maxTotalBytes: limits.maxTotalBytes,
    maxFileBytes: limits.maxTotalBytes,
    maxPathBytes: limits.maxPathBytes,
  };
  const filePaths = new Set<string>();
  const dirPaths = new Set<string>();
  const planned: Planned[] = [];
  let total = 0;
  files.forEach((file, index) => {
    if (typeof file !== "object" || file === null || typeof file.open !== "function") {
      throw new ArtifactDeliveryError("invalid_input", { index });
    }
    let path: string;
    try {
      path = validateArtifactPath(file.path, pathLimits);
    } catch (error) {
      if (error instanceof ArtifactManifestError) {
        throw new ArtifactDeliveryError(error.code === "path-too-long" ? "path_too_long" : "invalid_path", { index });
      }
      throw error;
    }
    if (!Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== "string" || !SHA256_HEX.test(file.sha256)) {
      throw new ArtifactDeliveryError("invalid_input", { index });
    }
    if (file.size > MAX_OCTAL_SIZE || file.size > limits.maxTotalBytes - total) {
      throw new ArtifactDeliveryError("too_large", { index });
    }
    total += file.size;
    if (filePaths.has(path)) throw new ArtifactDeliveryError("duplicate_path", { index });
    filePaths.add(path);
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) dirPaths.add(segments.slice(0, depth).join("/"));
    planned.push({ kind: "file", path, bytes: Buffer.from(path, "utf8"), file, index });
  });
  for (const dir of dirPaths) {
    if (filePaths.has(dir)) throw new ArtifactDeliveryError("path_conflict");
  }
  if (dirPaths.size > limits.maxEntries) throw new ArtifactDeliveryError("too_many_entries");
  for (const dir of dirPaths) planned.push({ kind: "dir", path: dir, bytes: Buffer.from(dir, "utf8"), file: undefined, index: undefined });
  // UTF-8 byte order puts every directory before its children ("a" < "a/b"), so parents are always emitted first.
  planned.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
  return { entries: planned, directories: dirPaths.size };
}

async function* chunksOf(content: TarContent): AsyncGenerator<Uint8Array> {
  for await (const chunk of content as AsyncIterable<Uint8Array>) yield chunk;
}

/**
 * Writes a deterministic tar of verified files into a private staging directory (0700 directory, 0600 file).
 *
 * The same file list always yields the same bytes: entries are sorted by the UTF-8 bytes of their path,
 * every implied directory is emitted (mode 0755) before its children, files have mode 0644 (0755 when marked
 * `executable`), uid/gid 0, empty owner names and mtime 0. The format is ustar; a path longer than 100 bytes gets a PAX `path` extended header
 * (the ustar name field then holds its first 100 bytes). Paths follow the rules of `validateArtifactPath`, and
 * the limits are checked on the declared sizes before anything is read or written.
 *
 * Files are streamed one at a time (memory is bounded by the source's chunk size). The writer counts and
 * hashes the bytes it receives and fails with `content_mismatch` if they differ from the declared `size` or
 * `sha256`, so what lands in the tar is exactly what the list claims. On any failure the staging directory is
 * removed.
 */
export async function writeDeterministicTar(options: {
  readonly stagingRoot: string;
  readonly files: readonly TarFileInput[];
  readonly limits: TarLimits;
  readonly signal?: AbortSignal;
}): Promise<StagedTar> {
  const { entries, directories } = plan(options.files, options.limits);
  const signal = options.signal;
  const cancelled = (): void => {
    if (signal?.aborted) throw new ArtifactDeliveryError("cancelled");
  };
  cancelled();

  let directory: string;
  try {
    directory = await createStagingDirectory(options.stagingRoot);
  } catch (error) {
    throw new ArtifactDeliveryError("staging_failed", { cause: error });
  }
  const dispose = async (): Promise<void> => {
    await fs.rm(directory, { recursive: true, force: true });
  };
  const path = join(directory, "artifact.tar");
  try {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      throw new ArtifactDeliveryError("staging_failed", { cause: error });
    }
    const sink = new TarSink(handle);
    try {
      let paxIndex = 0;
      for (const entry of entries) {
        cancelled();
        const isDir = entry.kind === "dir";
        const namePath = isDir ? `${entry.path}/` : entry.path;
        const nameBytes = Buffer.from(namePath, "utf8");
        const size = isDir ? 0 : (entry.file as TarFileInput).size;
        if (nameBytes.length > NAME_BYTES) {
          const payload = paxRecord("path", nameBytes);
          await sink.write(ustarHeader(Buffer.from(`PaxHeaders/${paxIndex}`), FILE_MODE, payload.length, "x"));
          paxIndex += 1;
          await sink.write(payload);
          await sink.write(Buffer.alloc(padding(payload.length)));
        }
        const name = nameBytes.length > NAME_BYTES ? truncateName(namePath) : nameBytes;
        const mode = isDir ? DIRECTORY_MODE : (entry.file as TarFileInput).executable === true ? EXECUTABLE_MODE : FILE_MODE;
        await sink.write(ustarHeader(name, mode, size, isDir ? "5" : "0"));
        if (isDir) continue;
        await streamFile(entry, sink, cancelled);
        await sink.write(Buffer.alloc(padding(size)));
      }
      await sink.write(Buffer.alloc(BLOCK * 2)); // end-of-archive marker
      await sink.flush();
    } finally {
      await handle.close();
    }
    return {
      directory,
      path,
      bytes: sink.written,
      sha256: sink.digest(),
      files: options.files.length,
      directories,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function streamFile(entry: Planned, sink: TarSink, cancelled: () => void): Promise<void> {
  const file = entry.file as TarFileInput;
  const index = entry.index as number;
  const hash = createHash("sha256");
  let seen = 0;
  let overflow = false;
  try {
    const content = await file.open();
    for await (const chunk of chunksOf(content)) {
      cancelled();
      if (!(chunk instanceof Uint8Array)) throw new ArtifactDeliveryError("source_unavailable", { index });
      seen += chunk.byteLength;
      if (seen > file.size) {
        overflow = true;
        break;
      }
      hash.update(chunk);
      await sink.write(chunk);
    }
  } catch (error) {
    if (error instanceof ArtifactDeliveryError) throw error;
    throw new ArtifactDeliveryError("source_unavailable", { index, cause: error });
  }
  if (overflow || seen !== file.size || hash.digest("hex") !== file.sha256) {
    throw new ArtifactDeliveryError("content_mismatch", { index });
  }
}
