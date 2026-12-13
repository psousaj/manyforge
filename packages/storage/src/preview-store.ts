import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { previews, projects } from "./schema";

/** Hard upper bound on a preview lifetime; migration 0002 enforces the same bound. */
export const MAX_PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_PREVIEW_TTL_MS = 1000;

const PREVIEW_ID = /^[0-9a-f]{32}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type PreviewStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. Injectable for tests. */
  readonly clock?: () => number;
};

export type CreatePreviewInput = {
  readonly projectId: string;
  /** SHA-256 (64 lowercase hex) of an artifact already committed to the artifact store. */
  readonly digest: string;
  /** Required lifetime, an integer between MIN_PREVIEW_TTL_MS and MAX_PREVIEW_TTL_MS. */
  readonly ttlMs: number;
};

export type CreatePreviewResult =
  | {
      readonly ok: true;
      /** 128-bit random id (32 lowercase hex). Returned once; only its hash is stored. */
      readonly previewId: string;
      readonly expiresAt: number;
    }
  | { readonly ok: false; readonly error: { readonly code: "project_not_found"; readonly projectId: string } };

export type ResolvedPreview = {
  readonly projectId: string;
  readonly digest: string;
  readonly expiresAt: number;
};

export function hashPreviewId(previewId: string): string {
  return createHash("sha256").update(previewId, "utf8").digest("hex");
}

/**
 * Maps an opaque preview id to one (projectId, digest). The id is never stored, only its
 * SHA-256, and a preview id alone is not an access credential. A preview is unresolvable
 * once expired or deleted; rows are kept for audit. The store does not check that the
 * artifact exists; the serving layer verifies that on every resolution.
 */
export class PreviewStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: PreviewStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    }
    return now;
  }

  create(input: CreatePreviewInput): CreatePreviewResult {
    if (typeof input.projectId !== "string" || !PROJECT_ID.test(input.projectId)) {
      throw new RangeError("projectId is not a valid identifier");
    }
    if (typeof input.digest !== "string" || !SHA256_HEX.test(input.digest)) {
      throw new RangeError("digest must be 64 lowercase hex characters");
    }
    if (
      !Number.isSafeInteger(input.ttlMs) ||
      input.ttlMs < MIN_PREVIEW_TTL_MS ||
      input.ttlMs > MAX_PREVIEW_TTL_MS
    ) {
      throw new RangeError(`ttlMs must be an integer between ${MIN_PREVIEW_TTL_MS} and ${MAX_PREVIEW_TTL_MS}`);
    }
    return this.#db.transaction(
      (tx): CreatePreviewResult => {
        const project = tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, input.projectId))
          .get();
        if (!project) return { ok: false, error: { code: "project_not_found", projectId: input.projectId } };
        const createdAt = this.#now();
        const expiresAt = createdAt + input.ttlMs;
        const previewId = randomBytes(16).toString("hex");
        tx.insert(previews)
          .values({
            idHash: hashPreviewId(previewId),
            projectId: input.projectId,
            digest: input.digest,
            createdAt,
            expiresAt,
          })
          .run();
        return { ok: true, previewId, expiresAt };
      },
      { behavior: "immediate" },
    );
  }

  /** Returns the target only for a well-formed, known, unexpired and undeleted preview. */
  resolve(previewId: string): ResolvedPreview | undefined {
    if (typeof previewId !== "string" || !PREVIEW_ID.test(previewId)) return undefined;
    const row = this.#db
      .select()
      .from(previews)
      .where(eq(previews.idHash, hashPreviewId(previewId)))
      .get();
    if (!row || row.deletedAt !== null) return undefined;
    if (this.#now() >= row.expiresAt) return undefined;
    return { projectId: row.projectId, digest: row.digest, expiresAt: row.expiresAt };
  }

  /**
   * Like `resolve`, but by the stored hash of the id: the hosting supervisor only knows a preview by its hash
   * after a restart (the id itself is never stored).
   */
  resolveByHash(idHash: string): ResolvedPreview | undefined {
    if (typeof idHash !== "string" || !SHA256_HEX.test(idHash)) return undefined;
    const row = this.#db.select().from(previews).where(eq(previews.idHash, idHash)).get();
    if (!row || row.deletedAt !== null) return undefined;
    if (this.#now() >= row.expiresAt) return undefined;
    return { projectId: row.projectId, digest: row.digest, expiresAt: row.expiresAt };
  }

  /** Idempotent. Returns true only when this call deleted a live preview. */
  delete(previewId: string): boolean {
    return this.#delete(previewId, undefined);
  }

  /**
   * Like `delete`, but matches only a preview of `projectId` and ignores expiry: an expired preview
   * that was never deleted still counts as approval of its digest for `ReleaseStore.publish`, so it
   * must stay revocable. Another project's, unknown and already deleted previews return false.
   */
  deleteForProject(projectId: string, previewId: string): boolean {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) return false;
    return this.#delete(previewId, projectId);
  }

  #delete(previewId: string, projectId: string | undefined): boolean {
    if (typeof previewId !== "string" || !PREVIEW_ID.test(previewId)) return false;
    return this.#db.transaction(
      (tx) => {
        const deleted = tx
          .update(previews)
          // Never before creation, even if the clock stepped backwards (a CHECK enforces it).
          .set({ deletedAt: sql`max(${previews.createdAt}, ${this.#now()})` })
          .where(
            and(
              eq(previews.idHash, hashPreviewId(previewId)),
              isNull(previews.deletedAt),
              projectId === undefined ? undefined : eq(previews.projectId, projectId),
            ),
          )
          .returning({ idHash: previews.idHash })
          .all();
        return deleted.length > 0;
      },
      { behavior: "immediate" },
    );
  }
}
