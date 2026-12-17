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
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { validateArtifactPath, parseArtifactManifest, type ArtifactEntry, type ArtifactLimits, type ArtifactManifest } from "./manifest";
import {
  ArtifactStoreError,
  DIR_MODE,
  FILE_MODE,
  MANIFEST_FILE,
  PERSISTED_LIMITS,
  PERSISTED_MAX_MANIFEST_BYTES,
  assertPathFits,
  ensurePrivateDirectory,
  errnoCode,
  fail,
  longestEntryPath,
  lstatOrUndefined,
  parseStoredManifest,
  requireManifestEntry,
  serializeManifest,
  stageFile,
  validateDigest,
  validateLimits,
  validateProjectId,
  validateRoot,
} from "./store-common";
import type {
  ArtifactCommitResult,
  ArtifactDescriptor,
  ArtifactFile,
  ArtifactStore,
  FilesystemArtifactDescriptor,
} from "./types";

export { ArtifactStoreError } from "./store-common";
export type { ArtifactStoreErrorCode, ArtifactFileInput } from "./store-common";
export type { ArtifactCommitResult, ArtifactDescriptor, ArtifactFile, ArtifactStore, FilesystemArtifactDescriptor } from "./types";

const SERVE_DIR = "serve";

export async function openArtifactStore(options: {
  readonly root: string;
  /** Admission limits for new uploads only; must not exceed the persisted-format bounds. */
  readonly limits: ArtifactLimits;
}): Promise<ArtifactStore> {
  const { root, limits } = options;
  validateLimits(limits);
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
    return parseStoredManifest(text, digest);
  }

  async function lookup(projectIdInput: string, digestInput: string): Promise<FilesystemArtifactDescriptor | undefined> {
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
        const target = join(serveDirectory, entry.path);
        await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
        await stageFile({ target, entry, chunks, signal });
      }
      if (seen.size !== manifest.entries.length) fail("missing-file", "manifest files were not all supplied");
      await writeFile(
        join(stagingDirectory, MANIFEST_FILE),
        serializeManifest(manifest),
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
        result = { created: false, artifact: existing as FilesystemArtifactDescriptor };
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

  /**
   * The path is rebuilt from the validated project id, the digest and a manifest entry, never taken from
   * the descriptor. The same checks `lookup` ran (a regular file of the declared size) run again, so a
   * file altered after the descriptor was cached still fails closed.
   */
  async function open(descriptor: ArtifactDescriptor, entryInput: ArtifactEntry): Promise<ArtifactFile> {
    const projectId = validateProjectId(descriptor.projectId);
    const digest = validateDigest(descriptor.digest);
    const entry = requireManifestEntry(descriptor.manifest, entryInput);
    validateArtifactPath(entry.path, PERSISTED_LIMITS);
    const file = join(artifactsDirectory, projectId, digest, SERVE_DIR, entry.path);
    const stat = await lstatOrUndefined(file, () => corrupt("stored file path is not a directory chain"));
    if (!stat?.isFile() || stat.size !== entry.size) corrupt("stored file is missing or altered");
    return { body: async () => Bun.file(file) };
  }

  async function removeProject(projectIdInput: string): Promise<void> {
    const projectId = validateProjectId(projectIdInput);
    const projectDirectory = join(artifactsDirectory, projectId);
    const stat = await lstatOrUndefined(projectDirectory, () => corrupt("project directory is invalid"));
    if (!stat) return;
    // Never follow a link out of the store: only a real directory of this store is removed.
    if (!stat.isDirectory()) corrupt("project directory is not a real directory");
    await rm(projectDirectory, { recursive: true, force: true });
  }

  return { commit, lookup, open, removeProject };
}
