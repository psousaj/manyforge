import { createHash } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { previewAccessCodes, previews, projects } from "./schema";
import {
  generateAccessCode,
  generateShortPreviewId,
  hashAccessCode,
  isAccessCode,
  isPreviewId,
  previewSlugProblem,
  type SlugProblem,
} from "./preview-id";

/** Hard upper bound on a preview lifetime; migration 0002 enforces the same bound. */
export const MAX_PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_PREVIEW_TTL_MS = 1000;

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
  /** Optional readable slug; the preview id becomes this slug instead of a random short id. */
  readonly slug?: string;
};

/** Why a preview could not be created for a slug (distinct from `project_not_found`). */
export type SlugCreateError =
  | { readonly code: "slug_invalid"; readonly reason: SlugProblem }
  | { readonly code: "slug_taken" };

export type CreatePreviewResult =
  | {
      readonly ok: true;
      /** The preview id: a slug when one was given, otherwise a 12-character short id. */
      readonly previewId: string;
      readonly expiresAt: number;
    }
  | {
      readonly ok: false;
      readonly error: { readonly code: "project_not_found"; readonly projectId: string } | SlugCreateError;
    };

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
    const slug = input.slug;
    if (slug !== undefined) {
      const problem = previewSlugProblem(slug);
      if (problem !== undefined) return { ok: false, error: { code: "slug_invalid", reason: problem } };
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
        const previewId = slug ?? generateShortPreviewId();
        if (slug !== undefined) {
          // Live-slug uniqueness (not deleted, not expired) is enforced here, inside the same immediate
          // transaction, so two concurrent creates cannot both take one slug. A deleted or expired preview
          // releases its slug without any cleanup job. Compare the id hash as well as the slug column so a
          // valid 32-hex slug cannot collide with a still-live legacy preview.
          const existing = tx
            .select({ idHash: previews.idHash })
            .from(previews)
            .where(and(eq(previews.idHash, hashPreviewId(previewId)), isNull(previews.deletedAt), gt(previews.expiresAt, createdAt)))
            .get();
          if (existing) return { ok: false, error: { code: "slug_taken" } };
        }
        const expiresAt = createdAt + input.ttlMs;
        tx.insert(previews)
          .values({
            idHash: hashPreviewId(previewId),
            projectId: input.projectId,
            digest: input.digest,
            createdAt,
            expiresAt,
            slug: slug ?? null,
          })
          .run();
        return { ok: true, previewId, expiresAt };
      },
      { behavior: "immediate" },
    );
  }

  /** Returns the target only for a well-formed, known, unexpired and undeleted preview. */
  resolve(previewId: string): ResolvedPreview | undefined {
    if (!isPreviewId(previewId)) return undefined;
    const row = this.#db
      .select()
      .from(previews)
      .where(and(eq(previews.idHash, hashPreviewId(previewId)), isNull(previews.deletedAt), gt(previews.expiresAt, this.#now())))
      .orderBy(desc(previews.id))
      .get();
    if (!row) return undefined;
    return { projectId: row.projectId, digest: row.digest, expiresAt: row.expiresAt };
  }

  /**
   * Like `resolve`, but by the stored hash of the id: the hosting supervisor only knows a preview by its hash
   * after a restart (the id itself is never stored).
   */
  resolveByHash(idHash: string): ResolvedPreview | undefined {
    if (typeof idHash !== "string" || !SHA256_HEX.test(idHash)) return undefined;
    const now = this.#now();
    const row = this.#db
      .select()
      .from(previews)
      .where(and(eq(previews.idHash, idHash), isNull(previews.deletedAt), gt(previews.expiresAt, now)))
      .orderBy(desc(previews.id))
      .get();
    if (!row) return undefined;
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
    if (!isPreviewId(previewId)) return false;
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
              eq(
                previews.id,
                this.#db
                  .select({ id: previews.id })
                  .from(previews)
                  .where(
                    and(
                      eq(previews.idHash, hashPreviewId(previewId)),
                      isNull(previews.deletedAt),
                      projectId === undefined ? undefined : eq(previews.projectId, projectId),
                    ),
                  )
                  .orderBy(desc(previews.id))
                  .limit(1),
              ),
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

  /**
   * Issues a fresh access code for a live preview and returns it once (only its SHA-256 is stored).
   * The code expires with the preview (the store reads the preview's own expiry). `undefined` when the
   * preview is unknown, deleted or expired.
   */
  createAccessCode(previewId: string): string | undefined {
    if (!isPreviewId(previewId)) throw new RangeError("previewId is not a valid preview id");
    const idHash = hashPreviewId(previewId);
    return this.#db.transaction(
      (tx) => {
        const now = this.#now();
        const preview = tx
          .select({ id: previews.id, expiresAt: previews.expiresAt })
          .from(previews)
          .where(and(eq(previews.idHash, idHash), isNull(previews.deletedAt), gt(previews.expiresAt, now)))
          .orderBy(desc(previews.id))
          .get();
        if (!preview) return undefined;
        const code = generateAccessCode();
        tx.insert(previewAccessCodes)
          .values({
            codeHash: hashAccessCode(code),
            previewId: preview.id,
            createdAt: now,
            expiresAt: preview.expiresAt,
          })
          .run();
        return code;
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Whether `code` is a live access code of `previewId`, returning the cookie expiry (the earlier of the
   * preview's and the code's own expiry) or `undefined`. A revoked code, a code for another preview, and a
   * deleted or expired preview all answer `undefined`, so they are indistinguishable from an unknown code.
   */
  verifyAccessCode(previewId: string, code: string): number | undefined {
    if (!isPreviewId(previewId) || !isAccessCode(code)) return undefined;
    const idHash = hashPreviewId(previewId);
    const now = this.#now();
    const preview = this.#db
      .select({ id: previews.id, expiresAt: previews.expiresAt })
      .from(previews)
      .where(and(eq(previews.idHash, idHash), isNull(previews.deletedAt), gt(previews.expiresAt, now)))
      .orderBy(desc(previews.id))
      .get();
    if (!preview) return undefined;
    const row = this.#db
      .select({ expiresAt: previewAccessCodes.expiresAt, revokedAt: previewAccessCodes.revokedAt })
      .from(previewAccessCodes)
      .where(and(eq(previewAccessCodes.codeHash, hashAccessCode(code)), eq(previewAccessCodes.previewId, preview.id)))
      .get();
    if (!row || row.revokedAt !== null || now >= row.expiresAt) return undefined;
    return Math.min(preview.expiresAt, row.expiresAt);
  }

  /** Revokes every live access code of a preview (idempotent). Unknown ids are ignored. */
  revokeAccessCodes(previewId: string): void {
    if (!isPreviewId(previewId)) return;
    const idHash = hashPreviewId(previewId);
    this.#db.transaction(
      (tx) => {
        const now = this.#now();
        // Revokes only the codes of the currently live row (a reused slug's old codes are already invalid:
        // their preview is deleted or expired, and `verifyAccessCode` checks liveness).
        const preview = tx
          .select({ id: previews.id })
          .from(previews)
          .where(and(eq(previews.idHash, idHash), isNull(previews.deletedAt)))
          .orderBy(desc(previews.id))
          .get();
        if (!preview) return;
        tx.update(previewAccessCodes)
          .set({ revokedAt: sql`max(${previewAccessCodes.createdAt}, ${now})` })
          .where(and(eq(previewAccessCodes.previewId, preview.id), isNull(previewAccessCodes.revokedAt)))
          .run();
      },
      { behavior: "immediate" },
    );
  }
}
