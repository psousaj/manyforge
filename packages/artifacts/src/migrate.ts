/**
 * One-shot, idempotent copy of the artifacts in a filesystem store to an object artifact store
 * (ADR 0011). It never deletes or modifies anything local: it only reports which local artifacts are
 * verified in the bucket and may therefore be removed by the operator.
 *
 * Every artifact is re-streamed through the object store's `commit`, so the same verification as an
 * upload applies (declared sizes, SHA-256, manifest checks, upload verification, manifest written last).
 * An artifact already in the bucket is not re-uploaded: its blobs are checked by HEAD (existence and
 * size) and only re-committed when something is missing. Running it again changes nothing.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ArtifactStoreError, PROJECT_ID, SHA256_HEX } from "./store-common";
import type { ObjectArtifactStore } from "./object-store";
import type { ArtifactFileInput } from "./store-common";
import type { ArtifactStore } from "./types";

export type MigrationStatus =
  /** Uploaded (or repaired) and verified in the bucket. */
  | "migrated"
  /** Already complete in the bucket; nothing was uploaded. */
  | "already-present"
  /** Dry run: would be uploaded. */
  | "pending"
  | "failed";

export interface MigratedArtifact {
  readonly projectId: string;
  readonly digest: string;
  readonly status: MigrationStatus;
  /** Sum of the artifact's file sizes. */
  readonly bytes: number;
  /** Safe, value-free reason for `failed`. */
  readonly error?: string;
}

export interface MigrationReport {
  readonly artifacts: readonly MigratedArtifact[];
  /** Directory entries under `artifacts/` that are not valid project ids or digests (left alone). */
  readonly ignoredEntries: number;
}

export interface MigrateOptions {
  /** The local store root (`<data root>/store`): `artifacts/<projectId>/<digest>/` is read from it. */
  readonly root: string;
  readonly source: Pick<ArtifactStore, "lookup" | "open">;
  readonly target: ObjectArtifactStore;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (artifact: MigratedArtifact) => void;
}

function describe(error: unknown): string {
  if (error instanceof ArtifactStoreError) return `${error.code}: ${error.message}`;
  if (error instanceof Error && error.name === "ArtifactManifestError") return `invalid manifest: ${(error as { code?: string }).code ?? "unknown"}`;
  return "unexpected error";
}

/** The files of a stored artifact as commit input, read lazily and one at a time. */
async function* localFiles(source: MigrateOptions["source"], descriptor: NonNullable<Awaited<ReturnType<ArtifactStore["lookup"]>>>): AsyncGenerator<ArtifactFileInput> {
  for (const entry of descriptor.manifest.entries) {
    const file = await (await source.open(descriptor, entry)).body();
    yield { path: entry.path, chunks: file.stream() as unknown as AsyncIterable<Uint8Array> };
  }
}

export async function migrateFilesystemArtifacts(options: MigrateOptions): Promise<MigrationReport> {
  const { root, source, target, signal } = options;
  const artifactsRoot = join(root, "artifacts");
  const results: MigratedArtifact[] = [];
  let ignoredEntries = 0;
  const record = (artifact: MigratedArtifact) => {
    results.push(artifact);
    options.onProgress?.(artifact);
  };

  const projects = (await readdir(artifactsRoot)).sort();
  for (const projectId of projects) {
    if (!PROJECT_ID.test(projectId)) {
      ignoredEntries++;
      continue;
    }
    const digests = (await readdir(join(artifactsRoot, projectId))).sort();
    for (const digest of digests) {
      signal?.throwIfAborted();
      if (!SHA256_HEX.test(digest)) {
        ignoredEntries++;
        continue;
      }
      let bytes = 0;
      try {
        const local = await source.lookup(projectId, digest); // verifies the local layout and sizes
        if (local === undefined) {
          ignoredEntries++;
          continue;
        }
        bytes = local.manifest.totalBytes;
        const existing = await target.lookup(projectId, digest);
        const missing = existing === undefined ? undefined : await target.verifyBlobs(existing, signal);
        if (existing !== undefined && missing !== undefined && missing.length === 0) {
          record({ projectId, digest, status: "already-present", bytes });
          continue;
        }
        if (options.dryRun === true) {
          record({ projectId, digest, status: "pending", bytes });
          continue;
        }
        // The raw manifest form (`version` and `entries`) is what `commit` validates.
        await target.commit({
          projectId,
          manifest: { version: local.manifest.version, entries: local.manifest.entries },
          files: localFiles(source, local),
          ...(signal !== undefined ? { signal } : {}),
        });
        // Trust nothing: look again at what the bucket now holds.
        const stored = await target.lookup(projectId, digest);
        const stillMissing = stored === undefined ? ["manifest"] : await target.verifyBlobs(stored, signal);
        if (stillMissing.length > 0) {
          record({ projectId, digest, status: "failed", bytes, error: "the bucket does not hold the whole artifact after upload" });
          continue;
        }
        record({ projectId, digest, status: "migrated", bytes });
      } catch (error) {
        if (signal?.aborted === true) throw error;
        record({ projectId, digest, status: "failed", bytes, error: describe(error) });
      }
    }
  }
  return { artifacts: results, ignoredEntries };
}

/** Human-readable summary, ending with what the operator may remove. Never lists a failed artifact as removable. */
export function formatMigrationReport(report: MigrationReport, root: string, options: { readonly dryRun?: boolean } = {}): string[] {
  const lines: string[] = [];
  const by = (status: MigrationStatus) => report.artifacts.filter((artifact) => artifact.status === status);
  const migrated = by("migrated");
  const present = by("already-present");
  const pending = by("pending");
  const failed = by("failed");
  const mib = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  lines.push(
    `${options.dryRun === true ? "dry run: " : ""}${report.artifacts.length} artifact(s): ${migrated.length} migrated, ${present.length} already in the bucket, ${pending.length} pending, ${failed.length} failed` +
      (report.ignoredEntries > 0 ? `; ${report.ignoredEntries} unrecognised entr${report.ignoredEntries === 1 ? "y" : "ies"} under artifacts/ left alone` : ""),
  );
  for (const artifact of failed) lines.push(`  FAILED ${artifact.projectId}/${artifact.digest}: ${artifact.error ?? "unknown"}`);
  if (options.dryRun === true) {
    lines.push("nothing was uploaded or changed");
    return lines;
  }
  const verified = [...migrated, ...present];
  lines.push("local files were NOT deleted or modified");
  if (verified.length > 0) {
    const total = verified.reduce((sum, artifact) => sum + artifact.bytes, 0);
    lines.push(
      failed.length === 0 && pending.length === 0
        ? `all ${verified.length} artifact(s) are verified in the bucket (${mib(total)} MiB of file content). Once the server runs with MANYFORGE_BLOB_STORE=s3 and you have checked a few sites, this frees the disk:`
        : `${verified.length} artifact(s) are verified in the bucket (${mib(total)} MiB). These local directories may be removed once the server runs with MANYFORGE_BLOB_STORE=s3 (the failed ones must stay):`,
    );
    if (failed.length === 0 && pending.length === 0) {
      lines.push(`  rm -rf ${join(root, "artifacts")}/*`);
    } else {
      for (const artifact of verified.slice(0, 100)) lines.push(`  rm -rf ${join(root, "artifacts", artifact.projectId, artifact.digest)}`);
      if (verified.length > 100) lines.push(`  ... and ${verified.length - 100} more`);
    }
  }
  return lines;
}
