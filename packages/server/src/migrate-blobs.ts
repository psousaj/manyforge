/**
 * `manyforge migrate-blobs [--dry-run]`: copies the artifacts of the filesystem store
 * (`<MANYFORGE_DATA_ROOT>/store/artifacts`) to the configured S3-compatible bucket (ADR 0011), verifies
 * them there and prints what may be removed locally. It needs only `MANYFORGE_DATA_ROOT` and the server's
 * `MANYFORGE_S3_*` variables (`MANYFORGE_BLOB_STORE` is implied), is idempotent and never deletes or
 * modifies a local file. Safe to run while the server is up: it uses its own scratch directory and never touches the
 * server's blob cache.
 */
import { mkdtemp, rm, stat, chmod } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_ARTIFACT_LIMITS,
  formatMigrationReport,
  migrateFilesystemArtifacts,
  openArtifactStore,
  type ArtifactLimits,
} from "@manyforge/artifacts";
import { openConfiguredArtifactStore, type OpenArtifactStoreOptions } from "./blob-store";
import { ConfigError, loadBlobMigrationConfig } from "./config";

export type MigrateBlobsOptions = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly args: readonly string[];
  readonly log: (line: string) => void;
  readonly limits?: ArtifactLimits;
  readonly storeOptions?: OpenArtifactStoreOptions;
};

/** Returns the process exit code: 0 all verified, 1 some artifacts failed, 2 nothing was attempted (usage or configuration). */
export async function runMigrateBlobs(options: MigrateBlobsOptions): Promise<number> {
  const { env, args, log } = options;
  const unknown = args.filter((arg) => arg !== "--dry-run");
  if (unknown.length > 0) {
    log("usage: manyforge migrate-blobs [--dry-run]");
    return 2;
  }
  const dryRun = args.includes("--dry-run");

  let config;
  try {
    config = loadBlobMigrationConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      log(error.message);
      return 2;
    }
    throw error;
  }
  const storeRoot = join(config.dataRoot, "store");
  if (!(await stat(storeRoot).then((info) => info.isDirectory(), () => false))) {
    log("no filesystem artifact store at MANYFORGE_DATA_ROOT/store; run this where the server's data directory is");
    return 2;
  }

  const limits = options.limits ?? DEFAULT_ARTIFACT_LIMITS;
  // The object store gets its own private scratch root, so it neither shares the server's staging and cache
  // directories nor sweeps them.
  const scratch = await mkdtemp(join(storeRoot, ".migrate-"));
  try {
    await chmod(scratch, 0o700);
    let target;
    try {
      const runtime = await openConfiguredArtifactStore(config, scratch, limits, { log, ...options.storeOptions });
      target = runtime.object;
    } catch (error) {
      log(`cannot reach the bucket: ${error instanceof Error ? error.message : "unknown error"}`);
      return 2;
    }
    if (target === undefined) return 2;
    const source = await openArtifactStore({ root: storeRoot, limits });
    const report = await migrateFilesystemArtifacts({
      root: storeRoot,
      source,
      target,
      dryRun,
      onProgress: (artifact) =>
        log(`${artifact.status.padEnd(15)} ${artifact.projectId}/${artifact.digest}${artifact.error !== undefined ? ` (${artifact.error})` : ""}`),
    });
    for (const line of formatMigrationReport(report, storeRoot, { dryRun })) log(line);
    return report.artifacts.some((artifact) => artifact.status === "failed") ? 1 : 0;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
