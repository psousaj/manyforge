/**
 * Filesystem store for verified, immutable static artifacts (compiled Astro output).
 *
 * Trust model (read before changing anything):
 * - The operator-owned `root` directory is a trusted, private boundary. Nobody else writes
 *   inside it while the store is in use. The store does not defend against a concurrent
 *   hostile local writer inside `root`; it only fails closed on layouts it can detect
 *   (symlinked root or store directories, non-directory/foreign-owned/group-or-world-
 *   writable root, tampered or symlinked artifact entries on lookup).
 * - All tenant data (manifest, file paths, file bytes) is untrusted. File paths come only
 *   from the verified manifest; input is byte streams, never local paths, archives, links
 *   or special files. Nothing here executes, decompresses or shells out.
 * - `root` itself must have no symlinked ancestors (realpath must equal the given path).
 *
 * Layout (all relative to `root`):
 *   .staging/<uuid>/                     private, per-commit, removed on every exit path
 *   artifacts/<projectId>/<digest>/      immutable once visible; created by one `rename`
 *     manifest.json                      internal metadata, outside the serve directory
 *     serve/<manifest paths...>          the only subtree intended for serving
 *
 * Known limits: crash residue in `.staging` is NOT scanned or removed (recovery is
 * deferred; no destructive scans). If removing this call's own staging directory fails,
 * `commit` throws `cleanup-failed` (never a success), leaving that exact directory behind;
 * a duplicate commit therefore also fails rather than reporting `created: false`.
 * Only files are fsynced, not directories, so power-loss durability of the final rename is
 * not claimed. Cancellation is observed between chunks and files and once more immediately
 * before the publishing `rename`; a rename that has been submitted is not undone, so an
 * abort that arrives after that point yields a normal successful publish. A source that
 * never yields cannot be interrupted (the transport layer must bound it). Lookup verifies
 * metadata, entry type and size, not file bytes (they were hashed on write). Stored files
 * are mode 0600 and directories 0700; granting a serving identity read access is a later,
 * deliberate decision.
 *
 * Linux path limit: every absolute path the store creates (staging and final layouts) must
 * fit in PATH_MAX including the NUL terminator; this is checked before staging is created.
 *
 * Persisted format bounds (`PERSISTED_*`) are fixed and independent from the admission
 * `limits` passed to `openArtifactStore`. Admission limits may be stricter (or changed
 * later) and only gate new uploads; they never make an already stored artifact unreadable.
 * Admission limits may not exceed the persisted bounds, or the store refuses to open.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsc, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ArtifactManifestError, parseArtifactManifest, type ArtifactLimits, type ArtifactManifest } from "./manifest";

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
  | "cleanup-failed";

/**
 * Messages never echo untrusted values. For `cleanup-failed`, `cleanupError` is the
 * filesystem error from removing staging, and `cause` is the original ingestion error when
 * the commit had already failed, otherwise the cleanup error itself.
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

function fail(code: ArtifactStoreErrorCode, message: string): never {
  throw new ArtifactStoreError(code, message);
}

export interface ArtifactFileInput {
  /** Manifest path of the file; must match a manifest entry exactly. */
  readonly path: string;
  /** Raw file bytes. Non-empty `Uint8Array` chunks only. */
  readonly chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

/** Minimal read-only view of a stored artifact. */
export interface ArtifactDescriptor {
  readonly projectId: string;
  readonly digest: string;
  readonly manifest: ArtifactManifest;
  /** Absolute directory holding the files named by `manifest.entries`. */
  readonly serveDirectory: string;
}

export interface ArtifactCommitResult {
  /** False when the identical artifact was already stored (nothing was overwritten). */
  readonly created: boolean;
  readonly artifact: ArtifactDescriptor;
}

export interface ArtifactStore {
  /**
   * Validates `manifest`, streams every file into private staging while enforcing declared
   * sizes and hashes, then publishes the whole artifact atomically. All input is always
   * verified, even when the artifact already exists. This call's staging directory is removed on
   * every path; if that fails, rejects with `cleanup-failed` instead of reporting success.
   */
  commit(args: {
    readonly projectId: string;
    readonly manifest: unknown;
    readonly files: Iterable<ArtifactFileInput> | AsyncIterable<ArtifactFileInput>;
    readonly signal?: AbortSignal;
  }): Promise<ArtifactCommitResult>;
  /** Returns the stored artifact or `undefined`; throws `corrupt-store` on inconsistency. */
  lookup(projectId: string, digest: string): Promise<ArtifactDescriptor | undefined>;
}

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MANIFEST_FILE = "manifest.json";
const SERVE_DIR = "serve";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** Linux PATH_MAX counts the terminating NUL. */
const PATH_MAX = 4096;

/**
 * Persisted-format bounds: the hard limits for what a stored `manifest.json` may contain.
 * Deliberately fixed and separate from admission limits, so reopening the store with
 * stricter quotas can never make a retained artifact unreadable.
 */
const PERSISTED_LIMITS: ArtifactLimits = Object.freeze({
  maxEntries: 10_000,
  maxPathBytes: 1024,
  maxFileBytes: Number.MAX_SAFE_INTEGER,
  maxTotalBytes: Number.MAX_SAFE_INTEGER,
});
// Canonical JSON written by this store: a path doubles at worst (`"` escapes), plus fixed
// per-entry overhead (keys, 64-hex digest, size digits, punctuation) of under 160 bytes.
const PERSISTED_MAX_MANIFEST_BYTES = PERSISTED_LIMITS.maxEntries * (PERSISTED_LIMITS.maxPathBytes * 2 + 160) + 64;

// Intrinsic %TypedArray%.prototype accessors so chunks cannot lie about type or length.
const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength")?.get as (
  this: unknown,
) => number;
const intrinsicTag = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)?.get as (
  this: unknown,
) => string | undefined;

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? (error as { code?: string }).code : undefined;
}

/** `undefined` for ENOENT; ENOTDIR (a path component is not a directory) is `onNotDir`. */
async function lstatOrUndefined(path: string, onNotDir?: () => never): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return undefined;
    if (code === "ENOTDIR" && onNotDir) onNotDir();
    throw error;
  }
}

function assertPathFits(path: string): void {
  if (Buffer.byteLength(path, "utf8") + 1 > PATH_MAX) {
    fail("path-too-long", "absolute path exceeds the platform path limit");
  }
}

function longestEntryPath(manifest: ArtifactManifest): string {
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

async function ensurePrivateDirectory(path: string, onNotDirectory: () => never): Promise<void> {
  try {
    await mkdir(path, { mode: DIR_MODE });
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
  }
  const stat = await lstat(path);
  if (!stat.isDirectory()) onNotDirectory();
}

async function validateRoot(root: string): Promise<void> {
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

function validateProjectId(projectId: unknown): string {
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
    fail("invalid-project-id", "project id is not a valid identifier");
  }
  return projectId;
}

function validateDigest(digest: unknown): string {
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

async function writeEntry(
  serveDirectory: string,
  entry: ArtifactManifest["entries"][number],
  chunks: ArtifactFileInput["chunks"],
  signal: AbortSignal | undefined,
): Promise<void> {
  if (
    typeof chunks !== "object" ||
    chunks === null ||
    (typeof (chunks as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] !== "function" &&
      typeof (chunks as Iterable<Uint8Array>)[Symbol.iterator] !== "function")
  ) {
    fail("invalid-input", "file input must provide a chunk iterable");
  }
  const target = join(serveDirectory, entry.path);
  await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
  // O_EXCL|O_NOFOLLOW: never reuse or follow anything that already exists at the target.
  const handle = await open(target, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, FILE_MODE);
  try {
    const hash = createHash("sha256");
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
      await writeAll(handle, copy);
      received += length;
    }
    if (received !== entry.size) fail("size-mismatch", "file is smaller than declared");
    if (hash.digest("hex") !== entry.sha256) fail("digest-mismatch", "file content does not match its digest");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function openArtifactStore(options: {
  readonly root: string;
  /** Admission limits for new uploads only; must not exceed the persisted-format bounds. */
  readonly limits: ArtifactLimits;
}): Promise<ArtifactStore> {
  const { root, limits } = options;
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
  await validateRoot(root);
  const artifactsDirectory = join(root, "artifacts");
  const stagingRoot = join(root, ".staging");
  const invalidRoot = (): never => fail("invalid-root", "store directory is not a real directory");
  await ensurePrivateDirectory(artifactsDirectory, invalidRoot);
  await ensurePrivateDirectory(stagingRoot, invalidRoot);

  function corrupt(message: string): never {
    return fail("corrupt-store", message);
  }

  async function readStoredManifest(directory: string, digest: string): Promise<ArtifactManifest> {
    const file = join(directory, MANIFEST_FILE);
    const stat = await lstatOrUndefined(file, () => corrupt("stored manifest is invalid"));
    if (!stat?.isFile() || stat.size > PERSISTED_MAX_MANIFEST_BYTES) corrupt("stored manifest is invalid");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      // Only a structurally broken path is corruption; EACCES/EMFILE/ENFILE/EIO etc. propagate.
      if (errnoCode(error) === "ENOTDIR") corrupt("stored manifest is invalid");
      throw error;
    }
    let manifest: ArtifactManifest;
    try {
      // Persisted bounds, not admission limits (see PERSISTED_LIMITS).
      manifest = parseArtifactManifest(JSON.parse(text), PERSISTED_LIMITS);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ArtifactManifestError) {
        corrupt("stored manifest is invalid");
      }
      throw error;
    }
    if (manifest.digest !== digest) corrupt("stored manifest does not match its digest");
    return manifest;
  }

  async function lookup(projectIdInput: string, digestInput: string): Promise<ArtifactDescriptor | undefined> {
    const projectId = validateProjectId(projectIdInput);
    const digest = validateDigest(digestInput);
    const projectDirectory = join(artifactsDirectory, projectId);
    const projectStat = await lstatOrUndefined(projectDirectory, () => corrupt("project directory is invalid"));
    if (!projectStat) return undefined;
    if (!projectStat.isDirectory()) corrupt("project directory is not a real directory");
    const directory = join(projectDirectory, digest);
    const stat = await lstatOrUndefined(directory, () => corrupt("artifact path is invalid"));
    if (!stat) return undefined;
    if (!stat.isDirectory()) corrupt("artifact path is not a real directory");
    const manifest = await readStoredManifest(directory, digest);
    const serveDirectory = join(directory, SERVE_DIR);
    for (const entry of manifest.entries) {
      const file = join(serveDirectory, entry.path);
      assertPathFits(file);
      // ENOTDIR here means a stored path component was replaced by a non-directory.
      const fileStat = await lstatOrUndefined(file, () => corrupt("stored file path is not a directory chain"));
      if (!fileStat?.isFile() || fileStat.size !== entry.size) corrupt("stored file is missing or altered");
      // Rejects any symlinked path component, not just a symlinked final file.
      if ((await realpath(file)) !== file) corrupt("stored file path traverses a link");
    }
    return Object.freeze({ projectId, digest, manifest, serveDirectory });
  }

  async function commit(args: Parameters<ArtifactStore["commit"]>[0]): Promise<ArtifactCommitResult> {
    const projectId = validateProjectId(args.projectId);
    const manifest = parseArtifactManifest(args.manifest, limits);
    const { signal } = args;

    // Both layouts must fit PATH_MAX before anything is created; the longest manifest path
    // bounds every file and directory path below it.
    const stagingId = randomUUID();
    const stagingDirectory = join(stagingRoot, stagingId);
    const longest = longestEntryPath(manifest);
    assertPathFits(join(stagingDirectory, SERVE_DIR, longest));
    const projectDirectory = join(artifactsDirectory, projectId);
    const finalDirectory = join(projectDirectory, manifest.digest);
    assertPathFits(join(finalDirectory, SERVE_DIR, longest));
    signal?.throwIfAborted();

    await mkdir(stagingDirectory, { mode: DIR_MODE }); // exclusive: unique and owned by this call
    let published = false;
    let result: ArtifactCommitResult | undefined;
    let failure: { readonly error: unknown } | undefined;
    try {
      const serveDirectory = join(stagingDirectory, SERVE_DIR);
      await mkdir(serveDirectory, { mode: DIR_MODE });
      const byPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
      const seen = new Set<string>();
      for await (const item of args.files) {
        signal?.throwIfAborted();
        if (typeof item !== "object" || item === null) fail("invalid-input", "file input is malformed");
        const path = item.path;
        const chunks = item.chunks;
        const entry = typeof path === "string" ? byPath.get(path) : undefined;
        if (!entry) fail("unexpected-file", "file is not part of the manifest");
        if (seen.has(entry.path)) fail("duplicate-file", "file was supplied more than once");
        seen.add(entry.path);
        await writeEntry(serveDirectory, entry, chunks, signal);
      }
      if (seen.size !== manifest.entries.length) fail("missing-file", "manifest files were not all supplied");
      await writeFile(
        join(stagingDirectory, MANIFEST_FILE),
        JSON.stringify({ version: manifest.version, entries: manifest.entries }),
        { flag: "wx", mode: FILE_MODE },
      );

      // Same classification as lookup: a symlink/file here is store corruption.
      await ensurePrivateDirectory(projectDirectory, () => corrupt("project directory is not a real directory"));
      // rename(2) would silently replace a symlink or empty directory, so require absence
      // first; a concurrent identical commit that wins in between makes rename fail
      // (non-empty target), which falls through to the verified-existing path below.
      if (!(await lstatOrUndefined(finalDirectory, () => corrupt("artifact path is invalid")))) {
        // Last cancellation point. Once rename is submitted it is not undone: an abort that
        // arrives later does not roll back a completed publish.
        signal?.throwIfAborted();
        try {
          await rename(stagingDirectory, finalDirectory);
          published = true;
        } catch (error) {
          if ((await lstatOrUndefined(finalDirectory)) === undefined) throw error;
        }
      }
      if (published) {
        result = {
          created: true,
          artifact: Object.freeze({
            projectId,
            digest: manifest.digest,
            manifest,
            serveDirectory: join(finalDirectory, SERVE_DIR),
          }),
        };
      } else {
        const existing = await lookup(projectId, manifest.digest);
        if (!existing) corrupt("artifact vanished during commit");
        result = { created: false, artifact: existing as ArtifactDescriptor };
      }
    } catch (error) {
      failure = { error };
    }
    if (!published) {
      // Only the exact directory created above; never a scan. A cleanup failure must not be
      // masked as success (including a duplicate commit), and keeps the original error.
      try {
        await rm(stagingDirectory, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new ArtifactStoreError("cleanup-failed", "failed to remove commit staging directory", {
          cause: failure ? failure.error : cleanupError,
          cleanupError,
        });
      }
    }
    if (failure) throw failure.error;
    return result as ArtifactCommitResult;
  }

  return { commit, lookup };
}
