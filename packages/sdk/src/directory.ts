/**
 * Reads a compiled static site (an Astro `dist/`) from the agent's own machine and turns it into
 * an artifact manifest plus a file opener, without ever holding more than one file handle open
 * while reading or more than one chunk in memory.
 *
 * The tree is untrusted input from the SDK's point of view (a prompt-injected agent, a build
 * script, a stray symlink): only regular files are accepted; symbolic links, FIFOs, sockets and
 * devices are refused, and nothing outside the given directory is read. Entry count, per file
 * size and total size are bounded from `lstat` before a single byte is hashed or sent.
 *
 * Race handling. Node and Bun have no `openat`/`fdopendir`, so a path-based walk cannot be made
 * race-free against a concurrent writer. Instead every step fails closed on any inconsistency it
 * can observe: each directory is opened with `O_DIRECTORY|O_NOFOLLOW`, its handle is kept open
 * while it is listed, and its device/inode (and again after the listing) must equal what `lstat`
 * recorded; each file is opened with `O_NOFOLLOW`, its device, inode and size must equal the scan,
 * and the real path of its parent must equal `<real root>/<relative dir>`. Bytes are re-hashed
 * while they are sent, so content that differs from the manifest aborts the upload. What this does
 * not claim: protection against a writer that keeps the tree self-consistent while rewriting it
 * (for example a hard link or an identical-looking replacement created before the scan), or a
 * guarantee that a listing equals one instant of the tree. Hard links are regular files and are
 * accepted. Empty directories carry no entry in the manifest.
 */
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  ArtifactManifestError,
  parseArtifactManifest,
  RUNTIME_DESCRIPTOR_PATH,
  type ArtifactEntry,
  type ArtifactLimits,
  type ArtifactManifest,
} from "@manyforge/artifacts";
import { ManyForgeClientError, ManyForgeError, type ClientErrorCode } from "./errors";

const CHUNK_BYTES = 256 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const ZERO_SHA256 = "0".repeat(64);

/** Supplies the bytes of one manifest entry; the SDK verifies size and SHA-256 while sending. */
export type ArtifactFileSource = (entry: ArtifactEntry) => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export type ScannedArtifact = {
  readonly manifest: ArtifactManifest;
  readonly source: ArtifactFileSource;
};

type Found = {
  readonly path: string;
  readonly abs: string;
  /** Where the real parent directory must resolve to: `<real root>/<relative dir>`. */
  readonly parent: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
};
type PendingDirectory = { readonly rel: string; readonly dev: number; readonly ino: number };

export type ScanOptions = {
  readonly signal?: AbortSignal | undefined;
  /** Test seam: runs right before a directory is opened during the walk. Not part of the public contract. */
  readonly onBeforeDirectoryOpen?: ((absolutePath: string) => Promise<void>) | undefined;
};

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
}

/** Typed failure for a filesystem call: the SDK's own errors pass through; anything else keeps only its errno. */
function fsFailure(code: ClientErrorCode, what: string, error: unknown): ManyForgeError {
  if (error instanceof ManyForgeError) return error;
  return new ManyForgeClientError(code, `${what} (${errnoCode(error) ?? "error"})`);
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ManyForgeClientError("aborted", "the operation was aborted");
}

function manifestError(error: unknown, found: readonly Found[]): never {
  if (error instanceof ArtifactManifestError) {
    const at = error.index === undefined ? undefined : found[error.index]?.path;
    const detail = at === undefined ? "" : `: ${at}`;
    throw new ManyForgeClientError("invalid_manifest", `artifact directory is not a valid artifact (${error.code})${detail}`, error.code);
  }
  throw error;
}

/** Opens a directory without following links and checks it is still the directory `lstat` saw. */
async function openDirectory(abs: string, expected: PendingDirectory, isRoot: boolean): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(abs, DIRECTORY_FLAGS);
  } catch (error) {
    // Linux reports a final symlink as ELOOP or, together with O_DIRECTORY, as ENOTDIR.
    if (errnoCode(error) === "ELOOP" || errnoCode(error) === "ENOTDIR") {
      const now = await lstat(abs).catch(() => undefined);
      if (now?.isSymbolicLink()) {
        throw new ManyForgeClientError("symlink_refused", "symbolic links are not allowed (a directory was replaced by a link)");
      }
    }
    throw fsFailure(isRoot ? "invalid_directory" : "file_changed", "cannot open a directory of the artifact", error);
  }
  try {
    const info = await handle.stat();
    if (!info.isDirectory() || info.dev !== expected.dev || info.ino !== expected.ino) {
      throw new ManyForgeClientError("file_changed", "a directory changed while the artifact was being scanned");
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw fsFailure("file_changed", "cannot inspect a directory of the artifact", error);
  }
}

async function walk(root: string, rootInfo: PendingDirectory, realRoot: string, limits: ArtifactLimits, options: ScanOptions): Promise<Found[]> {
  const found: Found[] = [];
  const pending: PendingDirectory[] = [rootInfo];
  let visited = 0;
  let totalBytes = 0;
  // A dynamic artifact may hold one large program; the manifest parser enforces the same rule on the final list.
  const dynamic = await lstat(join(root, RUNTIME_DESCRIPTOR_PATH)).then((info) => info.isFile(), () => false);
  const maxFileBytes = dynamic ? Math.max(limits.maxFileBytes, limits.maxDynamicFileBytes ?? 0) : limits.maxFileBytes;
  while (pending.length > 0) {
    const dir = pending.pop() as PendingDirectory;
    checkAborted(options.signal);
    const dirAbs = dir.rel === "" ? root : join(root, dir.rel);
    const dirParent = dir.rel === "" ? realRoot : join(realRoot, dir.rel);
    await options.onBeforeDirectoryOpen?.(dirAbs);
    // The handle pins the directory (its inode cannot be recycled) while it is listed.
    const handle = await openDirectory(dirAbs, dir, dir.rel === "");
    try {
      let listing;
      try {
        listing = await opendir(dirAbs);
      } catch (error) {
        throw fsFailure("invalid_directory", "cannot read an artifact directory", error);
      }
      try {
        // One directory is listed at a time; `for await` closes the listing on exit or error.
        for await (const dirent of listing) {
          checkAborted(options.signal);
          const name = dirent.name;
          if (name.includes("\uFFFD")) {
            throw new ManyForgeClientError("invalid_path", "a file name is not valid UTF-8", "invalid-path");
          }
          if (++visited > limits.maxEntries * 2) {
            throw new ManyForgeClientError("too_many_entries", "artifact directory has too many entries", "too-many-entries");
          }
          const path = dir.rel === "" ? name : `${dir.rel}/${name}`;
          if (Buffer.byteLength(path) > limits.maxPathBytes) {
            throw new ManyForgeClientError("invalid_path", `path is too long: ${path}`, "path-too-long");
          }
          const abs = join(root, path);
          let info;
          try {
            info = await lstat(abs);
          } catch (error) {
            throw fsFailure("file_changed", "cannot inspect an artifact entry", error);
          }
          if (info.isSymbolicLink()) {
            throw new ManyForgeClientError("symlink_refused", `symbolic links are not allowed: ${path}`);
          }
          if (info.isDirectory()) {
            pending.push({ rel: path, dev: info.dev, ino: info.ino });
            continue;
          }
          if (!info.isFile()) {
            throw new ManyForgeClientError("special_file_refused", `only regular files are allowed: ${path}`);
          }
          if (found.length >= limits.maxEntries) {
            throw new ManyForgeClientError("too_many_entries", "artifact directory has too many files", "too-many-entries");
          }
          if (info.size > maxFileBytes) {
            throw new ManyForgeClientError("file_too_large", `file exceeds the per-file limit: ${path}`, "file-too-large");
          }
          totalBytes += info.size;
          if (totalBytes > limits.maxTotalBytes) {
            throw new ManyForgeClientError("artifact_too_large", "artifact directory exceeds the total size limit", "total-too-large");
          }
          found.push({ path, abs, parent: dirParent, dev: info.dev, ino: info.ino, size: info.size });
        }
      } catch (error) {
        throw fsFailure("invalid_directory", "cannot read an artifact directory", error);
      }
      // The path must still lead to the directory we pinned.
      let after;
      try {
        after = await lstat(dirAbs);
      } catch (error) {
        throw fsFailure("file_changed", "cannot inspect an artifact directory", error);
      }
      if (!after.isDirectory() || after.dev !== dir.dev || after.ino !== dir.ino) {
        throw new ManyForgeClientError("file_changed", "a directory changed while the artifact was being scanned");
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  return found;
}

/**
 * Opens a scanned file and verifies it is still that regular file, inside the directory it was
 * found in. The caller closes the handle.
 */
async function openChecked(file: Found): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(file.abs, OPEN_FLAGS);
  } catch (error) {
    if (errnoCode(error) === "ELOOP") {
      throw new ManyForgeClientError("symlink_refused", `symbolic links are not allowed: ${file.path}`);
    }
    throw fsFailure("file_changed", "an artifact file disappeared or became unreadable", error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino || info.size !== file.size) {
      throw new ManyForgeClientError("file_changed", `file changed while the artifact was being read: ${file.path}`);
    }
    if ((await realpath(join(file.abs, ".."))) !== file.parent) {
      throw new ManyForgeClientError("file_changed", `file is no longer inside its directory: ${file.path}`);
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw fsFailure("file_changed", "cannot inspect an artifact file", error);
  }
}

async function* readChunks(handle: FileHandle, file: Found): AsyncGenerator<Uint8Array> {
  let position = 0;
  while (position < file.size) {
    const buffer = new Uint8Array(Math.min(CHUNK_BYTES, file.size - position)); // fresh: the HTTP layer may retain it
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position));
    } catch (error) {
      throw fsFailure("file_changed", "an artifact file could not be read", error);
    }
    if (bytesRead === 0) {
      throw new ManyForgeClientError("file_changed", `file shrank while the artifact was being read: ${file.path}`);
    }
    position += bytesRead;
    yield bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
  }
  let size: number;
  try {
    size = (await handle.stat()).size;
  } catch (error) {
    throw fsFailure("file_changed", "an artifact file could not be inspected", error);
  }
  if (size !== file.size) {
    throw new ManyForgeClientError("file_changed", `file changed while the artifact was being read: ${file.path}`);
  }
}

async function* openAndRead(file: Found): AsyncGenerator<Uint8Array> {
  const handle = await openChecked(file);
  try {
    yield* readChunks(handle, file);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function sha256Of(file: Found, signal: AbortSignal | undefined): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of openAndRead(file)) {
    checkAborted(signal); // leaving the loop closes the handle through the generator's `finally`
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * Scans and hashes `directory` (one file at a time) and returns its manifest and a streaming file
 * source. Throws `ManyForgeClientError` before anything is sent.
 */
export async function scanArtifactDirectory(
  directory: string,
  limits: ArtifactLimits,
  options: ScanOptions = {},
): Promise<ScannedArtifact> {
  checkAborted(options.signal);
  if (typeof directory !== "string" || directory.length === 0 || directory.includes("\0")) {
    throw new ManyForgeClientError("invalid_directory", "directory must be a non-empty path");
  }
  const root = resolve(directory);
  let rootInfo;
  let realRoot: string;
  try {
    rootInfo = await lstat(root);
    realRoot = await realpath(root);
  } catch (error) {
    throw fsFailure("invalid_directory", "artifact directory is not readable", error);
  }
  if (rootInfo.isSymbolicLink()) {
    throw new ManyForgeClientError("symlink_refused", "the artifact directory itself must not be a symbolic link");
  }
  if (!rootInfo.isDirectory()) {
    throw new ManyForgeClientError("invalid_directory", "artifact path is not a directory");
  }

  const found = await walk(root, { rel: "", dev: rootInfo.dev, ino: rootInfo.ino }, realRoot, limits, options);
  if (found.length === 0) throw new ManyForgeClientError("empty_artifact", "artifact directory contains no files");

  // Validate paths, counts and sizes with placeholder digests first: fail fast before hashing.
  try {
    parseArtifactManifest(
      { version: 1, entries: found.map((f) => ({ path: f.path, size: f.size, sha256: ZERO_SHA256 })) },
      limits,
    );
  } catch (error) {
    manifestError(error, found);
  }

  const entries: { path: string; size: number; sha256: string }[] = [];
  for (const file of found) {
    checkAborted(options.signal);
    entries.push({ path: file.path, size: file.size, sha256: await sha256Of(file, options.signal) });
  }
  let manifest: ArtifactManifest;
  try {
    manifest = parseArtifactManifest({ version: 1, entries }, limits);
  } catch (error) {
    manifestError(error, found);
  }

  const byPath = new Map(found.map((f) => [f.path, f]));
  const source: ArtifactFileSource = (entry) => {
    const file = byPath.get(entry.path);
    if (file === undefined) throw new ManyForgeClientError("invalid_manifest", "entry is not part of the scanned directory");
    return openAndRead(file);
  };
  return { manifest, source };
}
