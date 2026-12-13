/**
 * A bounded, on-disk, least-recently-used cache of verified blobs, the gateway's read path when
 * artifacts live in object storage.
 *
 * Trust model: the bucket is NOT trusted. A blob is cached and served only after the exact bytes
 * fetched were counted against the manifest's size and hashed to the manifest's SHA-256; a mismatch
 * (or a missing object) fails the read as `blob-corrupt` and nothing is written under the content
 * address. The cache directory itself, like the store root, is operator-private (0700, files 0600),
 * holds nothing but files named by a SHA-256, and a cached file is only trusted if it is still a regular
 * file of the expected size.
 *
 * Bounds: `cachedBytes + reservedBytes <= maxBytes` always. A fetch reserves the blob's declared
 * size before the first byte is requested, evicting least-recently-used entries to make room; when
 * the rest of the budget is held by other in-flight fetches it waits (until its own deadline). The
 * temporary file of an in-flight fetch lives in `.tmp/` inside the cache directory and is counted by
 * its reservation. Concurrent reads of the same blob share one fetch.
 *
 * Eviction unlinks the file. A response that already opened it keeps reading the unlinked inode, so an
 * eviction never corrupts a response in progress; the only race is an entry evicted between `read`
 * returning its path and the file being opened, which fails that request (never serves wrong bytes).
 * The entry just returned is the most recently used, so it is the last candidate.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsc } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { BlobBackendError, type BlobReadResult, type BlobRequestOptions } from "./blob-backend";
import { ArtifactStoreError, DIR_MODE, FILE_MODE, SHA256_HEX, errnoCode } from "./store-common";

export interface BlobCacheOptions {
  /** Absolute directory dedicated to the cache; created (0700) when missing. */
  readonly directory: string;
  /** Upper bound of cached plus in-flight bytes. Must be at least the largest blob that can be read. */
  readonly maxBytes: number;
  /** Fetches the object holding `sha256`. */
  readonly fetchBlob: (sha256: string, options: BlobRequestOptions) => Promise<BlobReadResult>;
  /** Deadline for one blob, including time spent waiting for budget. Default: 15 s + 1 s per MiB. */
  readonly timeoutMs?: (size: number) => number;
  /** Called when an object fails verification (missing, wrong size or wrong hash). Never throws. */
  readonly onIntegrityFailure?: (failure: { readonly sha256: string; readonly reason: "missing" | "size" | "hash" }) => void;
}

export interface BlobCacheStats {
  readonly entries: number;
  readonly cachedBytes: number;
  readonly reservedBytes: number;
  readonly maxBytes: number;
}

const TMP_DIR = ".tmp";
const MIB = 1024 * 1024;
/** 15 s plus 1 s per MiB: assumes at least 1 MiB/s from the bucket. */
export const defaultReadTimeoutMs = (size: number): number => 15_000 + Math.ceil(size / MIB) * 1000;

type Entry = { readonly size: number };

export class BlobCache {
  readonly #directory: string;
  readonly #tmp: string;
  readonly #maxBytes: number;
  readonly #fetchBlob: BlobCacheOptions["fetchBlob"];
  readonly #timeoutMs: (size: number) => number;
  readonly #onIntegrityFailure: NonNullable<BlobCacheOptions["onIntegrityFailure"]>;
  /** Insertion order is recency order: the first key is the least recently used. */
  readonly #index = new Map<string, Entry>();
  readonly #inflight = new Map<string, Promise<string>>();
  readonly #waiters = new Set<() => void>();
  #cachedBytes = 0;
  #reservedBytes = 0;

  private constructor(options: BlobCacheOptions) {
    this.#directory = options.directory;
    this.#tmp = join(options.directory, TMP_DIR);
    this.#maxBytes = options.maxBytes;
    this.#fetchBlob = options.fetchBlob;
    this.#timeoutMs = options.timeoutMs ?? defaultReadTimeoutMs;
    this.#onIntegrityFailure = options.onIntegrityFailure ?? (() => undefined);
  }

  /**
   * Prepares the directory: removes every temporary file (a crash residue), deletes anything that is
   * not a regular file named by a SHA-256, rebuilds the index from what is left (oldest modification
   * first) and evicts down to the budget.
   */
  static async open(options: BlobCacheOptions): Promise<BlobCache> {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
      throw new TypeError("maxBytes must be a positive safe integer");
    }
    const cache = new BlobCache(options);
    await mkdir(options.directory, { recursive: true, mode: DIR_MODE });
    const directoryStat = await lstat(options.directory);
    if (!directoryStat.isDirectory()) throw new TypeError("the blob cache path is not a directory");
    await rm(cache.#tmp, { recursive: true, force: true });
    await mkdir(cache.#tmp, { mode: DIR_MODE });
    const found: Array<{ sha256: string; size: number; mtimeMs: number }> = [];
    for (const name of await readdir(options.directory)) {
      if (name === TMP_DIR) continue;
      const path = join(options.directory, name);
      const info = await lstat(path);
      if (SHA256_HEX.test(name) && info.isFile()) found.push({ sha256: name, size: info.size, mtimeMs: info.mtimeMs });
      else await rm(path, { recursive: true, force: true });
    }
    found.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of found) {
      cache.#index.set(item.sha256, { size: item.size });
      cache.#cachedBytes += item.size;
    }
    while (cache.#cachedBytes > cache.#maxBytes && cache.#index.size > 0) await cache.#evictOldest();
    return cache;
  }

  stats(): BlobCacheStats {
    return {
      entries: this.#index.size,
      cachedBytes: this.#cachedBytes,
      reservedBytes: this.#reservedBytes,
      maxBytes: this.#maxBytes,
    };
  }

  /**
   * The path of a local file holding exactly the `size` bytes that hash to `sha256`, fetching and
   * verifying them first when they are not cached. Rejects with `blob-unavailable` (storage cannot be
   * reached in time) or `blob-corrupt` (the object is missing or does not match); never returns a path
   * to unverified bytes.
   */
  async read(sha256: string, size: number): Promise<string> {
    if (!SHA256_HEX.test(sha256) || !Number.isSafeInteger(size) || size < 0 || size > this.#maxBytes) {
      throw new ArtifactStoreError("invalid-input", "blob address is not valid");
    }
    const path = join(this.#directory, sha256);
    const cached = this.#index.get(sha256);
    if (cached !== undefined) {
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile() === true && info.size === size && cached.size === size) {
        // Re-insert: most recently used.
        if (this.#index.delete(sha256)) this.#index.set(sha256, cached);
        return path;
      }
      // Gone, replaced or resized behind our back: forget it and fetch again.
      await this.#forget(sha256);
    }
    let flight = this.#inflight.get(sha256);
    if (flight === undefined) {
      flight = this.#fetch(sha256, size).finally(() => this.#inflight.delete(sha256));
      this.#inflight.set(sha256, flight);
    }
    return flight;
  }

  async #forget(sha256: string): Promise<void> {
    const entry = this.#index.get(sha256);
    if (entry === undefined) return;
    this.#index.delete(sha256);
    this.#cachedBytes -= entry.size;
    await rm(join(this.#directory, sha256), { force: true });
    this.#wake();
  }

  async #evictOldest(): Promise<void> {
    const oldest = this.#index.keys().next();
    if (oldest.done === true) return;
    await this.#forget(oldest.value);
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }

  /** Holds `size` bytes of budget, evicting LRU entries, or waits for in-flight fetches to finish. */
  async #reserve(size: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      while (this.#cachedBytes + this.#reservedBytes + size > this.#maxBytes && this.#index.size > 0) {
        await this.#evictOldest();
      }
      if (this.#cachedBytes + this.#reservedBytes + size <= this.#maxBytes) {
        this.#reservedBytes += size;
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          this.#waiters.delete(done);
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          this.#waiters.delete(done);
          reject(signal.reason);
        };
        this.#waiters.add(done);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  #release(size: number): void {
    this.#reservedBytes -= size;
    this.#wake();
  }

  async #fetch(sha256: string, size: number): Promise<string> {
    const timeoutMs = this.#timeoutMs(size);
    const signal = AbortSignal.timeout(timeoutMs);
    const unavailable = (cause?: unknown) =>
      new ArtifactStoreError("blob-unavailable", "object storage is unavailable", { cause: cause ?? new Error("unavailable") });
    const corrupt = (reason: "missing" | "size" | "hash") => {
      try {
        this.#onIntegrityFailure({ sha256, reason });
      } catch {
        // An observer must never change the outcome.
      }
      return new ArtifactStoreError("blob-corrupt", `stored object failed verification (${reason})`);
    };
    try {
      await this.#reserve(size, signal);
    } catch (error) {
      // Only running out of time while waiting for budget is an outage; a filesystem error is not.
      if (signal.aborted) throw unavailable();
      throw error;
    }
    const tmpPath = join(this.#tmp, randomUUID());
    let reserved = true;
    try {
      let result: BlobReadResult;
      try {
        result = await this.#fetchBlob(sha256, { signal, timeoutMs });
      } catch (error) {
        if (error instanceof BlobBackendError && error.kind === "not-found") throw corrupt("missing");
        throw unavailable(error instanceof BlobBackendError ? error : undefined);
      }
      const reader = result.stream.getReader();
      try {
        if (result.size !== size) throw corrupt("size");
        const handle = await open(tmpPath, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, FILE_MODE);
        try {
          const hash = createHash("sha256");
          let received = 0;
          for (;;) {
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
              chunk = await reader.read();
            } catch (error) {
              throw unavailable(error instanceof BlobBackendError ? error : undefined);
            }
            if (chunk.done) break;
            received += chunk.value.byteLength;
            // Never write a byte beyond the declared size.
            if (received > size) throw corrupt("size");
            hash.update(chunk.value);
            await handle.write(chunk.value);
          }
          if (received !== size) throw corrupt("size");
          if (hash.digest("hex") !== sha256) throw corrupt("hash");
        } finally {
          await handle.close();
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      const finalPath = join(this.#directory, sha256);
      // Same content address, same bytes: a rename over an existing file only replaces identical data.
      await rename(tmpPath, finalPath);
      this.#reservedBytes -= size;
      reserved = false;
      this.#index.delete(sha256);
      this.#index.set(sha256, { size });
      this.#cachedBytes += size;
      return finalPath;
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      if (reserved) this.#release(size);
      else this.#wake();
    }
  }
}

/** Test helper: does the cache directory hold exactly these content addresses? */
export async function listCachedBlobs(directory: string): Promise<string[]> {
  const names: string[] = [];
  for (const name of await readdir(directory)) {
    if (name === TMP_DIR) continue;
    const info = await stat(join(directory, name)).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isFile() === true) names.push(name);
  }
  return names.sort();
}
