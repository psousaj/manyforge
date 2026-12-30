/**
 * Artifact store whose blobs live in S3-compatible object storage (Cloudflare R2), with the filesystem
 * only as bounded scratch space (ADR 0011). It has the same contract as the filesystem store
 * (`openArtifactStore`): everything is verified while it streams in, an artifact is visible only once
 * complete, and committed artifacts are immutable.
 *
 * Object layout (immutable; no object is ever overwritten):
 *   blobs/sha256/<hex>                         file bytes, content-addressed and shared by every
 *                                              artifact and project that contains them
 *   artifacts/<projectId>/<digest>/manifest.json   the artifact; per project, like the filesystem
 *                                              store, so one project can never reach another's artifact
 *
 * Commit (the order is the crash-safety argument):
 *   1. Every file is streamed into private local staging with the same checks as the filesystem store
 *      (declared sizes, SHA-256, manifest paths), so nothing reaches the bucket until the whole input
 *      is valid. Staging is bounded by the admission limits (one artifact at a time per commit).
 *   2. Each distinct blob is uploaded only if absent, then verified: size and ETag against the MD5 of
 *      the staged bytes, else (opaque ETag, e.g. multipart or encryption) a read-back SHA-256.
 *      A blob that already exists under the address but does not match is `blob-conflict`: it is never
 *      replaced; the operator removes it.
 *   3. The manifest is put last. It is the commit record: an artifact exists if and only if its
 *      manifest object does. A crash between 2 and 3 leaves only unreferenced blobs, which no lookup can
 *      reach and a retry re-uses. There is no sweeper: unreferenced blobs cost storage, not correctness
 *      (see the ADR for the garbage-collection constraint: blobs are shared, so deletion needs reference
 *      counting across every manifest).
 *
 * Reads go through `BlobCache` (see there): fetched, re-hashed, then cached with an LRU budget. A failed
 * verification or an unreachable bucket is an error, never partial or unverified content.
 *
 * Local files: `<root>/.staging/<uuid>/` (removed on every exit path; stale ones from a crashed process
 * older than STALE_STAGING_MS are removed at open) and `<root>/blob-cache/`.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { BlobBackendError, type BlobBackend, type BlobMetadata, type BlobRequestOptions } from "./blob-backend";
import { BlobCache, defaultReadTimeoutMs, type BlobCacheStats } from "./blob-cache";
import { parseArtifactManifest, type ArtifactEntry, type ArtifactLimits, type ArtifactManifest } from "./manifest";
import {
  ArtifactStoreError,
  DIR_MODE,
  PERSISTED_MAX_MANIFEST_BYTES,
  SHA256_HEX,
  ensurePrivateDirectory,
  fail,
  parseStoredManifest,
  requireManifestEntry,
  serializeManifest,
  stageFile,
  validateDigest,
  validateLimits,
  validateProjectId,
  validateRoot,
} from "./store-common";
import type { ArtifactCommitResultOf, ArtifactDescriptor, ArtifactFile, ArtifactStoreOf } from "./types";

const MIB = 1024 * 1024;
export const DEFAULT_BLOB_CACHE_BYTES = 1024 * MIB;
const STALE_STAGING_MS = 15 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const blobKey = (sha256: string): string => `blobs/sha256/${sha256}`;
export const manifestKey = (projectId: string, digest: string): string => `artifacts/${projectId}/${digest}/manifest.json`;

export interface ObjectArtifactStoreOptions {
  /** Operator-private local directory for staging and the blob cache (same rules as the filesystem store's root). */
  readonly root: string;
  /** Admission limits for new uploads; must not exceed the persisted-format bounds. */
  readonly limits: ArtifactLimits;
  readonly backend: BlobBackend;
  /** Cache budget in bytes; at least `limits.maxFileBytes`. Default 1 GiB. */
  readonly cacheBytes?: number;
  /** Blobs uploaded in parallel by one commit. Default 4. */
  readonly uploadConcurrency?: number;
  /** Deadline for one upload or verification request of `size` bytes. Default 30 s + 2 s per MiB. */
  readonly requestTimeoutMs?: (size: number) => number;
  /** Deadline for fetching one blob into the cache. Default 15 s + 1 s per MiB. */
  readonly readTimeoutMs?: (size: number) => number;
  /** Told when an object fails verification, so the operator can see a tampered or damaged bucket. */
  readonly onIntegrityFailure?: (failure: { readonly key: string; readonly reason: "missing" | "size" | "hash" }) => void;
}

export interface ObjectArtifactStore extends ArtifactStoreOf<ArtifactDescriptor> {
  /** Keys of the artifact's blobs that are missing from the bucket or have the wrong size (one HEAD each). */
  verifyBlobs(descriptor: ArtifactDescriptor, signal?: AbortSignal): Promise<readonly string[]>;
  cacheStats(): BlobCacheStats;
}

const defaultRequestTimeout = (size: number) => 30_000 + Math.ceil(size / MIB) * 2000;

/** Backend failures become store errors that say nothing about the endpoint, keys or credentials. */
function storageFailure(error: unknown): unknown {
  if (error instanceof BlobBackendError) {
    return new ArtifactStoreError("blob-unavailable", error.message, { cause: error });
  }
  return error;
}

async function readBounded(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > max) fail("blob-corrupt", "stored object is larger than allowed");
      parts.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Runs `items` through `worker` with at most `limit` in flight; the first failure cancels the rest. */
async function runPool<T>(items: readonly T[], limit: number, signal: AbortSignal | undefined, worker: (item: T, signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const lane = async () => {
    while (failure === undefined && next < items.length) {
      const item = items[next++] as T;
      try {
        controller.signal.throwIfAborted();
        await worker(item, controller.signal);
      } catch (error) {
        failure ??= { error };
        controller.abort(error);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (failure !== undefined) throw failure.error;
}

export async function openObjectArtifactStore(options: ObjectArtifactStoreOptions): Promise<ObjectArtifactStore> {
  const { root, backend } = options;
  validateLimits(options.limits);
  const cacheBytes = options.cacheBytes ?? DEFAULT_BLOB_CACHE_BYTES;
  if (!Number.isSafeInteger(cacheBytes) || cacheBytes < options.limits.maxFileBytes) {
    throw new TypeError("cacheBytes must be a safe integer of at least the largest admissible file");
  }
  // A blob must fit the cache to be served, so a cache under the dynamic per-file limit lowers that limit to its size.
  const { maxDynamicFileBytes } = options.limits;
  const limits = maxDynamicFileBytes === undefined ? options.limits : { ...options.limits, maxDynamicFileBytes: Math.min(maxDynamicFileBytes, cacheBytes) };
  const concurrency = options.uploadConcurrency ?? 4;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new TypeError("uploadConcurrency must be an integer from 1 to 32");
  }
  const requestTimeout = options.requestTimeoutMs ?? defaultRequestTimeout;
  const readTimeout = options.readTimeoutMs ?? defaultReadTimeoutMs;
  await validateRoot(root);
  const stagingRoot = join(root, ".staging");
  const invalidRoot = (): never => fail("invalid-root", "store directory is not a real directory");
  await ensurePrivateDirectory(stagingRoot, invalidRoot);

  // Crash residue: only this process's own kind of directory, only when old enough that no live commit
  // can own it. Never a recursive scan beyond the exact entries removed.
  const now = Date.now();
  for (const name of await readdir(stagingRoot)) {
    if (!UUID.test(name)) continue;
    const path = join(stagingRoot, name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() === true && now - info.mtimeMs > STALE_STAGING_MS) await rm(path, { recursive: true, force: true });
  }

  const report = (key: string, reason: "missing" | "size" | "hash") => {
    try {
      options.onIntegrityFailure?.({ key, reason });
    } catch {
      // An observer must never change the outcome.
    }
  };
  const cache = await BlobCache.open({
    directory: join(root, "blob-cache"),
    maxBytes: cacheBytes,
    fetchBlob: (sha256, requestOptions) => backend.get(blobKey(sha256), requestOptions),
    ...(options.readTimeoutMs !== undefined ? { timeoutMs: options.readTimeoutMs } : {}),
    onIntegrityFailure: ({ sha256, reason }) => report(blobKey(sha256), reason),
  });

  const requestOptions = (size: number, signal?: AbortSignal): BlobRequestOptions => ({
    timeoutMs: requestTimeout(size),
    ...(signal !== undefined ? { signal } : {}),
  });

  async function head(key: string, size: number, signal?: AbortSignal): Promise<BlobMetadata | undefined> {
    try {
      return await backend.head(key, requestOptions(size, signal));
    } catch (error) {
      throw storageFailure(error);
    }
  }

  /** Reads `key` back and compares it byte for byte (manifest) or by SHA-256 (blob). */
  async function readBack(key: string, size: number, check: (bytes: Uint8Array) => boolean, signal?: AbortSignal): Promise<boolean> {
    try {
      const result = await backend.get(key, requestOptions(size, signal));
      if (result.size !== size) {
        await result.stream.cancel().catch(() => undefined);
        return false;
      }
      return check(await readBounded(result.stream, size));
    } catch (error) {
      if (error instanceof BlobBackendError && error.kind === "not-found") return false;
      throw storageFailure(error);
    }
  }

  /** Size and checksum of an object already in the bucket: ETag = MD5 of the bytes, else a read-back. */
  async function verifyObject(
    key: string,
    meta: BlobMetadata,
    expected: { readonly size: number; readonly md5: string; readonly matches: (bytes: Uint8Array) => boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    if (meta.size !== expected.size) fail("blob-conflict", "an object under this content address has the wrong size");
    if (meta.etag === expected.md5) return;
    if (!(await readBack(key, expected.size, expected.matches, signal))) {
      fail("blob-conflict", "an object under this content address does not hold the expected bytes");
    }
  }

  /** Puts `body` under `key` unless the key exists, then verifies whatever is there. Returns whether this call created it. */
  async function ensureObject(
    key: string,
    body: Blob,
    expected: { readonly size: number; readonly md5: string; readonly matches: (bytes: Uint8Array) => boolean },
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let created = false;
    let meta = await head(key, expected.size, signal);
    if (meta === undefined) {
      try {
        created = (await backend.putIfAbsent(key, body, requestOptions(expected.size, signal))) === "created";
      } catch (error) {
        throw storageFailure(error);
      }
      meta = await head(key, expected.size, signal);
      if (meta === undefined) fail("blob-unavailable", "object storage did not keep the uploaded object");
    }
    await verifyObject(key, meta, expected, signal);
    return created;
  }

  async function lookup(projectIdInput: string, digestInput: string): Promise<ArtifactDescriptor | undefined> {
    const projectId = validateProjectId(projectIdInput);
    const digest = validateDigest(digestInput);
    const key = manifestKey(projectId, digest);
    let manifest: ArtifactManifest;
    try {
      // Manifests are small in practice; the read deadline of one MiB keeps a stalled bucket from holding a request.
      const result = await backend.get(key, { timeoutMs: readTimeout(MIB) });
      if (result.size > PERSISTED_MAX_MANIFEST_BYTES) {
        await result.stream.cancel().catch(() => undefined);
        report(key, "size");
        fail("blob-corrupt", "stored manifest failed verification");
      }
      const bytes = await readBounded(result.stream, PERSISTED_MAX_MANIFEST_BYTES);
      try {
        manifest = parseStoredManifest(new TextDecoder("utf-8", { fatal: true }).decode(bytes), digest);
      } catch (error) {
        if (error instanceof ArtifactStoreError || error instanceof TypeError) {
          report(key, "hash");
          fail("blob-corrupt", "stored manifest failed verification");
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof BlobBackendError && error.kind === "not-found") return undefined;
      throw storageFailure(error);
    }
    return Object.freeze({ projectId, digest, manifest });
  }

  async function commit(args: Parameters<ObjectArtifactStore["commit"]>[0]): Promise<ArtifactCommitResultOf<ArtifactDescriptor>> {
    const projectId = validateProjectId(args.projectId);
    const manifest = parseArtifactManifest(args.manifest, limits);
    const { signal } = args;
    signal?.throwIfAborted();

    const stagingDirectory = join(stagingRoot, randomUUID());
    await mkdir(stagingDirectory, { mode: DIR_MODE }); // exclusive: unique and owned by this call
    let result: ArtifactCommitResultOf<ArtifactDescriptor> | undefined;
    let failure: { readonly error: unknown } | undefined;
    try {
      // 1. Stage and verify every file. Files are named by manifest position, never by tenant path.
      const indexOf = new Map(manifest.entries.map((entry, index) => [entry.path, index]));
      const staged = new Map<number, { readonly path: string; readonly md5: string }>();
      for await (const item of args.files) {
        signal?.throwIfAborted();
        if (typeof item !== "object" || item === null) fail("invalid-input", "file input is malformed");
        const index = typeof item.path === "string" ? indexOf.get(item.path) : undefined;
        const entry = index === undefined ? undefined : manifest.entries[index];
        if (index === undefined || entry === undefined) fail("unexpected-file", "file is not part of the manifest");
        if (staged.has(index)) fail("duplicate-file", "file was supplied more than once");
        const target = join(stagingDirectory, String(index));
        const { md5 } = await stageFile({ target, entry, chunks: item.chunks, signal, md5: true });
        staged.set(index, { path: target, md5: md5 as string });
      }
      if (staged.size !== manifest.entries.length) fail("missing-file", "manifest files were not all supplied");

      // 2. Upload each distinct blob (content-addressed) and verify it.
      const unique = new Map<string, { readonly path: string; readonly md5: string; readonly entry: ArtifactEntry }>();
      for (const [index, file] of staged) {
        const entry = manifest.entries[index] as ArtifactEntry;
        if (!unique.has(entry.sha256)) unique.set(entry.sha256, { ...file, entry });
      }
      await runPool([...unique.entries()], concurrency, signal, async ([sha256, item], poolSignal) => {
        await ensureObject(
          blobKey(sha256),
          Bun.file(item.path),
          {
            size: item.entry.size,
            md5: item.md5,
            matches: (bytes) => createHash("sha256").update(bytes).digest("hex") === sha256,
          },
          poolSignal,
        );
      });

      // 3. The manifest is the commit record. Last cancellation point: a put already submitted is not undone.
      signal?.throwIfAborted();
      const text = serializeManifest(manifest);
      const bytes = new TextEncoder().encode(text);
      const created = await ensureObject(
        manifestKey(projectId, manifest.digest),
        new Blob([bytes]),
        {
          size: bytes.byteLength,
          md5: createHash("md5").update(bytes).digest("hex"),
          matches: (read) => Buffer.compare(read, bytes) === 0,
        },
        undefined,
      );
      result = { created, artifact: Object.freeze({ projectId, digest: manifest.digest, manifest }) };
    } catch (error) {
      failure = { error };
    }
    try {
      await rm(stagingDirectory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new ArtifactStoreError("cleanup-failed", "failed to remove commit staging directory", {
        cause: failure ? failure.error : cleanupError,
        cleanupError,
      });
    }
    if (failure) throw failure.error;
    return result as ArtifactCommitResultOf<ArtifactDescriptor>;
  }

  async function open(descriptor: ArtifactDescriptor, entryInput: ArtifactEntry): Promise<ArtifactFile> {
    validateProjectId(descriptor.projectId);
    validateDigest(descriptor.digest);
    const entry = requireManifestEntry(descriptor.manifest, entryInput);
    if (!SHA256_HEX.test(entry.sha256)) fail("invalid-input", "entry has no valid content hash");
    return { body: async () => Bun.file(await cache.read(entry.sha256, entry.size)) };
  }

  async function verifyBlobs(descriptor: ArtifactDescriptor, signal?: AbortSignal): Promise<readonly string[]> {
    validateProjectId(descriptor.projectId);
    validateDigest(descriptor.digest);
    const unique = new Map<string, number>();
    for (const entry of descriptor.manifest.entries) unique.set(entry.sha256, entry.size);
    const missing: string[] = [];
    await runPool([...unique.entries()], concurrency, signal, async ([sha256, size], poolSignal) => {
      const meta = await head(blobKey(sha256), size, poolSignal);
      if (meta === undefined || meta.size !== size) missing.push(blobKey(sha256));
    });
    return missing.sort();
  }

  const effective = limits.maxDynamicFileBytes === undefined ? {} : { maxDynamicFileBytes: limits.maxDynamicFileBytes };
  return { commit, lookup, open, verifyBlobs, cacheStats: () => cache.stats(), ...effective };
}
