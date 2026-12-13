/**
 * Pieces shared by the filesystem store (`store.ts`) and the object-storage store
 * (`object-store.ts`): the error type, identifier validation, the persisted-format bounds, the
 * verified single-file staging write and the stored-manifest parser. Nothing here is exported from
 * the package index except through the two stores.
 */
import { createHash } from "node:crypto";
import { constants as fsc, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { ArtifactManifestError, parseArtifactManifest, type ArtifactEntry, type ArtifactLimits, type ArtifactManifest } from "./manifest";

export type ArtifactStoreErrorCode =
  | "invalid-root"
  | "invalid-project-id"
  | "invalid-digest"
  | "invalid-input"
  | "invalid-chunk"
  | "missing-file"
  | "duplicate-file"
  | "unexpected-file"
  | "size-mismatch"
  | "digest-mismatch"
  | "corrupt-store"
  | "path-too-long"
  | "cleanup-failed"
  /** Object storage could not be reached in time or answered with a server error (serve as 503). */
  | "blob-unavailable"
  /** An object is missing, has the wrong size or hashes to something else (serve as 503, never serve it). */
  | "blob-corrupt"
  /** An object already stored under a content address does not hold that content (never overwritten). */
  | "blob-conflict";

/**
 * Messages never echo untrusted values (or object-storage URLs, which carry signatures). For
 * `cleanup-failed`, `cleanupError` is the filesystem error from removing staging, and `cause` is the
 * original ingestion error when the commit had already failed, otherwise the cleanup error itself.
 */
export class ArtifactStoreError extends Error {
  readonly code: ArtifactStoreErrorCode;
  readonly cleanupError?: unknown;
  constructor(code: ArtifactStoreErrorCode, message: string, options?: { cause: unknown; cleanupError?: unknown }) {
    super(message, options ? { cause: options.cause } : undefined);
    this.name = "ArtifactStoreError";
    this.code = code;
    if (options && "cleanupError" in options) this.cleanupError = options.cleanupError;
  }
}

export function fail(code: ArtifactStoreErrorCode, message: string): never {
  throw new ArtifactStoreError(code, message);
}

export interface ArtifactFileInput {
  /** Manifest path of the file; must match a manifest entry exactly. */
  readonly path: string;
  /** Raw file bytes. Non-empty `Uint8Array` chunks only. */
  readonly chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

export const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const MANIFEST_FILE = "manifest.json";
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
/** Linux PATH_MAX counts the terminating NUL. */
export const PATH_MAX = 4096;

/**
 * Persisted-format bounds: the hard limits for what a stored `manifest.json` may contain.
 * Deliberately fixed and separate from admission limits, so reopening the store with
 * stricter quotas can never make a retained artifact unreadable.
 */
export const PERSISTED_LIMITS: ArtifactLimits = Object.freeze({
  maxEntries: 10_000,
  maxPathBytes: 1024,
  maxFileBytes: Number.MAX_SAFE_INTEGER,
  maxTotalBytes: Number.MAX_SAFE_INTEGER,
});
// Canonical JSON written by the stores: a path doubles at worst (`"` escapes), plus fixed
// per-entry overhead (keys, 64-hex digest, size digits, punctuation) of under 160 bytes.
export const PERSISTED_MAX_MANIFEST_BYTES = PERSISTED_LIMITS.maxEntries * (PERSISTED_LIMITS.maxPathBytes * 2 + 160) + 64;

// Intrinsic %TypedArray%.prototype accessors so chunks cannot lie about type or length.
const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength")?.get as (
  this: unknown,
) => number;
const intrinsicTag = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)?.get as (
  this: unknown,
) => string | undefined;

export function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? (error as { code?: string }).code : undefined;
}

/** `undefined` for ENOENT; ENOTDIR (a path component is not a directory) is `onNotDir`. */
export async function lstatOrUndefined(path: string, onNotDir?: () => never): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return undefined;
    if (code === "ENOTDIR" && onNotDir) onNotDir();
    throw error;
  }
}

export function assertPathFits(path: string): void {
  if (Buffer.byteLength(path, "utf8") + 1 > PATH_MAX) {
    fail("path-too-long", "absolute path exceeds the platform path limit");
  }
}

export function longestEntryPath(manifest: ArtifactManifest): string {
  let longest = "";
  let longestBytes = -1;
  for (const entry of manifest.entries) {
    const bytes = Buffer.byteLength(entry.path, "utf8");
    if (bytes > longestBytes) {
      longest = entry.path;
      longestBytes = bytes;
    }
  }
  return longest;
}

export async function ensurePrivateDirectory(path: string, onNotDirectory: () => never): Promise<void> {
  try {
    await mkdir(path, { mode: DIR_MODE });
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
  }
  const stat = await lstat(path);
  if (!stat.isDirectory()) onNotDirectory();
}

export async function validateRoot(root: string): Promise<void> {
  if (typeof root !== "string" || !isAbsolute(root) || resolve(root) !== root) {
    fail("invalid-root", "root must be a normalized absolute path");
  }
  const stat = await lstatOrUndefined(root, () => fail("invalid-root", "root must be an existing directory"));
  if (!stat || !stat.isDirectory()) fail("invalid-root", "root must be an existing directory, not a link");
  if ((await realpath(root)) !== root) fail("invalid-root", "root path must not traverse symlinks");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    fail("invalid-root", "root must be owned by the current user");
  }
  if ((stat.mode & 0o022) !== 0) fail("invalid-root", "root must not be group or world writable");
}

export function validateLimits(limits: ArtifactLimits): void {
  // Fail fast on bad limits before touching disk.
  const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (
    typeof limits !== "object" ||
    limits === null ||
    !positive(limits.maxEntries) ||
    !positive(limits.maxTotalBytes) ||
    !positive(limits.maxFileBytes) ||
    !positive(limits.maxPathBytes)
  ) {
    throw new TypeError("limits must be positive safe integers");
  }
  if (limits.maxEntries > PERSISTED_LIMITS.maxEntries || limits.maxPathBytes > PERSISTED_LIMITS.maxPathBytes) {
    throw new TypeError("limits exceed the persisted artifact format bounds");
  }
}

export function validateProjectId(projectId: unknown): string {
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
    fail("invalid-project-id", "project id is not a valid identifier");
  }
  return projectId;
}

export function validateDigest(digest: unknown): string {
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) {
    fail("invalid-digest", "digest must be 64 lowercase hex characters");
  }
  return digest;
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    if (bytesWritten <= 0) throw new Error("file write made no progress");
    offset += bytesWritten;
  }
}

/**
 * Streams `chunks` into `target` (created exclusively, never following links), enforcing the declared
 * size and SHA-256 of `entry`. With `md5`, also returns the MD5 of the bytes, which the object store
 * compares with the ETag of a single-part upload (a transport check; the SHA-256 is the integrity
 * check). The parent directory must exist.
 */
export async function stageFile(args: {
  readonly target: string;
  readonly entry: ArtifactEntry;
  readonly chunks: ArtifactFileInputChunks;
  readonly signal: AbortSignal | undefined;
  readonly md5?: boolean;
}): Promise<{ readonly md5?: string }> {
  const { target, entry, chunks, signal } = args;
  if (
    typeof chunks !== "object" ||
    chunks === null ||
    (typeof (chunks as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] !== "function" &&
      typeof (chunks as Iterable<Uint8Array>)[Symbol.iterator] !== "function")
  ) {
    fail("invalid-input", "file input must provide a chunk iterable");
  }
  // O_EXCL|O_NOFOLLOW: never reuse or follow anything that already exists at the target.
  const handle = await open(target, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, FILE_MODE);
  try {
    const hash = createHash("sha256");
    const md5 = args.md5 === true ? createHash("md5") : undefined;
    let received = 0;
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      if (intrinsicTag.call(chunk) !== "Uint8Array") fail("invalid-chunk", "chunk is not a Uint8Array");
      const length = intrinsicByteLength.call(chunk);
      if (length === 0) fail("invalid-chunk", "empty chunks are not accepted");
      // Bound check happens before any excess byte is copied or written.
      if (length > entry.size - received) fail("size-mismatch", "file is larger than declared");
      // Private copy: the producer may mutate its buffer after yielding, so hash and
      // write exactly the same snapshot.
      const copy = new Uint8Array(length);
      copy.set(chunk);
      hash.update(copy);
      md5?.update(copy);
      await writeAll(handle, copy);
      received += length;
    }
    if (received !== entry.size) fail("size-mismatch", "file is smaller than declared");
    if (hash.digest("hex") !== entry.sha256) fail("digest-mismatch", "file content does not match its digest");
    await handle.sync();
    return md5 === undefined ? {} : { md5: md5.digest("hex") };
  } finally {
    await handle.close();
  }
}

type ArtifactFileInputChunks = ArtifactFileInput["chunks"];

const entryIndexes = new WeakMap<ArtifactManifest, ReadonlyMap<string, ArtifactEntry>>();

/**
 * `open` only serves entries of the descriptor's own manifest: a caller can never name a path or a
 * content hash that the artifact does not list. Returns the manifest's own entry.
 */
export function requireManifestEntry(manifest: ArtifactManifest, entry: ArtifactEntry): ArtifactEntry {
  let index = entryIndexes.get(manifest);
  if (index === undefined) {
    index = new Map(manifest.entries.map((candidate) => [candidate.path, candidate]));
    entryIndexes.set(manifest, index);
  }
  const own = typeof entry === "object" && entry !== null ? index.get(entry.path) : undefined;
  if (own === undefined || own.sha256 !== entry.sha256 || own.size !== entry.size) {
    fail("invalid-input", "entry is not part of the artifact");
  }
  return own;
}

/** The canonical JSON both stores persist for a manifest (digest and totals are re-derived on read). */
export function serializeManifest(manifest: ArtifactManifest): string {
  return JSON.stringify({ version: manifest.version, entries: manifest.entries });
}

/**
 * Parses stored manifest text against the persisted bounds and requires it to hash to `digest`.
 * Any structural problem is `corrupt-store`; unrelated errors propagate.
 */
export function parseStoredManifest(text: string, digest: string): ArtifactManifest {
  let manifest: ArtifactManifest;
  try {
    // Persisted bounds, not admission limits (see PERSISTED_LIMITS).
    manifest = parseArtifactManifest(JSON.parse(text), PERSISTED_LIMITS);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ArtifactManifestError) {
      fail("corrupt-store", "stored manifest is invalid");
    }
    throw error;
  }
  if (manifest.digest !== digest) fail("corrupt-store", "stored manifest does not match its digest");
  return manifest;
}
