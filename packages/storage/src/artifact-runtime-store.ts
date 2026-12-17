import { and, eq } from "drizzle-orm";
import type { StorageDb } from "./database";
import { artifactRuntimes, ARTIFACT_RUNTIME_KINDS } from "./schema";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type ArtifactRuntimeKind = (typeof ARTIFACT_RUNTIME_KINDS)[number];

/**
 * The validated descriptor of a dynamic artifact, field for field what `@manyforge/artifacts` produces
 * (`RuntimeDescriptor`): this package does not depend on it, and the shapes are checked structurally where
 * the two meet.
 */
export type ArtifactRuntimeInput = {
  readonly kind: ArtifactRuntimeKind;
  /** Catalog alias, for example `bun-1.4.5`. */
  readonly runtime: string;
  /** The catalog's immutable image for the alias at the time the artifact was accepted. */
  readonly imageRef: string;
  readonly entry: string;
  readonly port: number;
  readonly health: { readonly path: string; readonly timeoutSeconds: number };
  readonly env: { readonly required: readonly string[]; readonly optional: readonly string[] };
  /** Guest memory the app declared (MiB); absent or `undefined` means the operator's default applies. */
  readonly memoryMiB?: number | undefined;
};

export type ArtifactRuntimeRecord = ArtifactRuntimeInput & {
  readonly projectId: string;
  readonly digest: string;
  /** Epoch milliseconds. */
  readonly createdAt: number;
};

export type ArtifactRuntimeStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. */
  readonly clock?: () => number;
};

/**
 * Derived, immutable runtime descriptors of dynamic artifacts (ADR 0012). The artifact is the source of
 * truth; a row is a cache of its validated descriptor that survives restarts and is rebuilt when missing.
 * Rows are never updated, replaced or deleted (migration 0010 enforces it with triggers), so `record` of an
 * existing key returns the stored row.
 */
export class ArtifactRuntimeStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: ArtifactRuntimeStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
  }

  get(projectId: string, digest: string): ArtifactRuntimeRecord | undefined {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) return undefined;
    if (typeof digest !== "string" || !SHA256_HEX.test(digest)) return undefined;
    const row = this.#db
      .select()
      .from(artifactRuntimes)
      .where(and(eq(artifactRuntimes.projectId, projectId), eq(artifactRuntimes.digest, digest)))
      .get();
    return row === undefined ? undefined : toRecord(row);
  }

  /** Stores the descriptor of `(projectId, digest)` unless a row exists; returns the stored row either way. */
  record(projectId: string, digest: string, descriptor: ArtifactRuntimeInput): ArtifactRuntimeRecord {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
      throw new RangeError("projectId is not a valid identifier");
    }
    if (typeof digest !== "string" || !SHA256_HEX.test(digest)) {
      throw new RangeError("digest must be 64 lowercase hex characters");
    }
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    }
    return this.#db.transaction(
      (tx) => {
        // The write transaction is immediate, so nothing can insert between this read and the insert below.
        // The existing row is immutable and wins; the database's no-replace trigger would abort an insert.
        const existing = tx
          .select()
          .from(artifactRuntimes)
          .where(and(eq(artifactRuntimes.projectId, projectId), eq(artifactRuntimes.digest, digest)))
          .get();
        if (existing !== undefined) return toRecord(existing);
        tx.insert(artifactRuntimes)
          .values({
            projectId,
            digest,
            kind: descriptor.kind,
            runtimeAlias: descriptor.runtime,
            imageRef: descriptor.imageRef,
            entry: descriptor.entry,
            port: descriptor.port,
            healthPath: descriptor.health.path,
            healthTimeoutS: descriptor.health.timeoutSeconds,
            envRequired: JSON.stringify(descriptor.env.required),
            envOptional: JSON.stringify(descriptor.env.optional),
            memoryMiB: descriptor.memoryMiB ?? null,
            createdAt: now,
          })
          .run();
        const row = tx
          .select()
          .from(artifactRuntimes)
          .where(and(eq(artifactRuntimes.projectId, projectId), eq(artifactRuntimes.digest, digest)))
          .get();
        if (row === undefined) throw new Error("artifact runtime row vanished");
        return toRecord(row);
      },
      { behavior: "immediate" },
    );
  }
}

function toRecord(row: typeof artifactRuntimes.$inferSelect): ArtifactRuntimeRecord {
  return Object.freeze({
    projectId: row.projectId,
    digest: row.digest,
    kind: row.kind,
    runtime: row.runtimeAlias,
    imageRef: row.imageRef,
    entry: row.entry,
    port: row.port,
    health: Object.freeze({ path: row.healthPath, timeoutSeconds: row.healthTimeoutS }),
    env: Object.freeze({
      required: Object.freeze(JSON.parse(row.envRequired) as string[]),
      optional: Object.freeze(JSON.parse(row.envOptional) as string[]),
    }),
    ...(row.memoryMiB === null ? {} : { memoryMiB: row.memoryMiB }),
    createdAt: row.createdAt,
  });
}
