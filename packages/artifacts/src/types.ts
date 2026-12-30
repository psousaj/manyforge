import type { ArtifactEntry, ArtifactManifest } from "./manifest";
import type { ArtifactFileInput } from "./store-common";

/** Minimal read-only view of a stored artifact, whichever backend holds the bytes. */
export interface ArtifactDescriptor {
  readonly projectId: string;
  readonly digest: string;
  readonly manifest: ArtifactManifest;
}

/** A descriptor from the filesystem store, which also exposes where the files live. */
export interface FilesystemArtifactDescriptor extends ArtifactDescriptor {
  /** Absolute directory holding the files named by `manifest.entries`. */
  readonly serveDirectory: string;
}

export interface ArtifactCommitResultOf<D extends ArtifactDescriptor> {
  /** False when the identical artifact was already stored (nothing was overwritten). */
  readonly created: boolean;
  readonly artifact: D;
}

export type ArtifactCommitResult = ArtifactCommitResultOf<FilesystemArtifactDescriptor>;

/**
 * One file of a stored artifact, ready to serve. `open` is cheap and checks what can be checked
 * without the bytes; `body` produces the bytes, already verified (a filesystem artifact was hashed on
 * write and is checked by size and type; an object-storage blob is re-hashed on every fetch and only
 * then cached). Metadata requests (HEAD, 304) never call `body`, so they never touch the bucket.
 */
export interface ArtifactFile {
  readonly body: () => Promise<Blob>;
}

export interface ArtifactStoreOf<D extends ArtifactDescriptor> {
  /** Set when the store takes less than the configured `maxDynamicFileBytes` allows: its effective limit. */
  readonly maxDynamicFileBytes?: number;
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
  }): Promise<ArtifactCommitResultOf<D>>;
  /** Returns the stored artifact or `undefined`; throws `corrupt-store` on inconsistency. */
  lookup(projectId: string, digest: string): Promise<D | undefined>;
  /**
   * Opens one manifest entry of `descriptor` (which must come from this store's `lookup` or `commit`).
   * Rejects with `corrupt-store` when the stored file is gone or altered, and, for object storage, with
   * `blob-unavailable` or `blob-corrupt` when the bytes cannot be fetched or fail verification.
   */
  open(descriptor: ArtifactDescriptor, entry: ArtifactEntry): Promise<ArtifactFile>;
}

/** The filesystem store (`openArtifactStore`): its artifacts are per project, so a project's can be removed. */
export type ArtifactStore = ArtifactStoreOf<FilesystemArtifactDescriptor> & {
  /**
   * Removes every artifact of the project (its directory under `artifacts/`). Nothing is shared with another project in this store.
   * Idempotent: a project with no artifacts is a no-op. Refuses (`corrupt-store`) a project path that is not a real directory.
   */
  removeProject(projectId: string): Promise<void>;
};
/** What the server and the gateways need: any backend. A filesystem store is assignable to it. */
export type AnyArtifactStore = ArtifactStoreOf<ArtifactDescriptor>;
