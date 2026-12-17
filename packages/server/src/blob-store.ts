/**
 * Opens the artifact store the configuration asks for: the filesystem store by default, or the
 * object-storage store (ADR 0011) with a startup probe of the bucket.
 */
import {
  BlobBackendError,
  S3BlobBackend,
  openArtifactStore,
  openObjectArtifactStore,
  type AnyArtifactStore,
  type ArtifactLimits,
  type BlobBackend,
  type ObjectArtifactStore,
} from "@manyforge/artifacts";
import type { ServerConfig } from "./config";

export type ArtifactStoreRuntime = {
  readonly store: AnyArtifactStore;
  /** The same store, typed for object storage, when that is what was opened. */
  readonly object?: ObjectArtifactStore;
  /** Where blobs live, for the start-up banner; never includes credentials. */
  readonly description: string;
  /**
   * Removes every artifact of a project. Only the filesystem store has it: its artifacts are per project. The object store has
   * none: its blobs are content-addressed and shared by every project (ADR 0011), and the backend can neither list nor delete, so a
   * deleted project's manifests and blobs stay in the bucket until a garbage collection (which needs reference counting).
   */
  readonly removeProject?: (projectId: string) => Promise<void>;
};

export type OpenArtifactStoreOptions = {
  readonly log?: (line: string) => void;
  /** Test seam: the backend to use instead of building the S3 one from the configuration. */
  readonly backend?: BlobBackend;
  readonly probeTimeoutMs?: number;
};

/**
 * Bad credentials or a missing bucket refuse the start (a configuration mistake the operator must
 * fix); an unreachable or failing endpoint only warns, because published sites that are already cached
 * must keep serving and the next requests retry (they answer 503 until storage is back).
 */
export async function openConfiguredArtifactStore(
  config: Pick<ServerConfig, "blobStore">,
  storeRoot: string,
  limits: ArtifactLimits,
  options: OpenArtifactStoreOptions = {},
): Promise<ArtifactStoreRuntime> {
  const log = options.log ?? ((line: string) => console.error(line));
  const blob = config.blobStore;
  if (blob === undefined) {
    const store = await openArtifactStore({ root: storeRoot, limits });
    return { store, description: "filesystem", removeProject: (projectId) => store.removeProject(projectId) };
  }
  const backend =
    options.backend ??
    new S3BlobBackend({
      endpoint: blob.endpoint,
      bucket: blob.bucket,
      region: blob.region,
      accessKeyId: blob.accessKeyId,
      secretAccessKey: blob.secretAccessKey,
    });
  try {
    await backend.probe({ timeoutMs: options.probeTimeoutMs ?? 10_000 });
  } catch (error) {
    if (error instanceof BlobBackendError && (error.kind === "denied" || error.kind === "failed")) {
      throw new Error(
        error.kind === "denied"
          ? "object storage refused the credentials or the bucket policy; check MANYFORGE_S3_ACCESS_KEY_ID, MANYFORGE_S3_SECRET_ACCESS_KEY and that the token covers the bucket"
          : `object storage check failed: ${error.message}; check MANYFORGE_S3_ENDPOINT and MANYFORGE_S3_BUCKET`,
      );
    }
    log("manyforge: object storage is not reachable at startup; uploads and files that are not cached answer 503 until it is");
  }
  const store = await openObjectArtifactStore({
    root: storeRoot,
    limits,
    backend,
    cacheBytes: blob.cacheBytes,
    onIntegrityFailure: ({ key, reason }) => log(`manyforge: object storage: ${key} failed verification (${reason}) and is not served`),
  });
  return { store, object: store, description: `object storage (bucket ${blob.bucket}, local cache up to ${blob.cacheBytes} bytes)` };
}
