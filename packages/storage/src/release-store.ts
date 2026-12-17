import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { StorageIntegrityError } from "./deployment-store";
import { previews, productionPointers, projects, releaseHistory } from "./schema";

/**
 * How many previously published digests, in addition to the current one, stay protected from
 * deletion and remain eligible for rollback or republish. "Previously published" digests are
 * counted distinct and ordered by their most recent appearance in the project's history, so
 * rolling back to an old digest refreshes it. Changing this constant changes what `isProtected`
 * reports and which digests may be rolled back to; it never rewrites history.
 */
export const RELEASE_RETENTION_COUNT = 5;

export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 500;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type ReleaseStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. Read inside the write transaction. */
  readonly clock?: () => number;
};

export type ReleaseAction = "publish" | "rollback";

/**
 * How a history entry got past the "publish only previewed digests" rule: `preview` is the normal path (the digest
 * was previewed, or it is a rollback or a republish of an already published digest); `direct` means the caller asked
 * to publish straight to production and the preview requirement was actually skipped (ADR 0007, amendment).
 */
export type ReleaseSource = "preview" | "direct";

export type CurrentRelease = {
  readonly projectId: string;
  readonly digest: string;
  /** Per-project sequence number of the history entry that made this digest current. */
  readonly seq: number;
  /** Epoch milliseconds of that entry. */
  readonly at: number;
};

export type ReleaseHistoryEntry = {
  readonly projectId: string;
  readonly seq: number;
  readonly digest: string;
  readonly action: ReleaseAction;
  readonly at: number;
  /** The digest that was live immediately before this entry; null for a project's first publish. */
  readonly previousDigest: string | null;
  readonly source: ReleaseSource;
};

export type ReleaseChangeInput = {
  readonly projectId: string;
  /** Required explicitly: the digest the caller believes is live, or null for "nothing published yet". */
  readonly expectedCurrentDigest: string | null;
};

export type PublishInput = ReleaseChangeInput & {
  /** SHA-256 (64 lowercase hex) of the artifact to make live. */
  readonly digest: string;
  /**
   * Opt-in: publish a digest that has no live preview. Only the preview requirement is relaxed: the project, the
   * expected-current check and retention of an already published digest apply as always. The caller must have
   * verified that the artifact belongs to this project.
   */
  readonly direct?: boolean;
};

export type RollbackInput = ReleaseChangeInput & {
  readonly toDigest: string;
};

export type ReleaseChangeError =
  | { readonly code: "project_not_found"; readonly projectId: string }
  /** `current` is the digest that is live now (null when nothing is published). */
  | { readonly code: "stale_current"; readonly current: string | null }
  /** The digest is not referenced by a non-deleted preview of this project nor previously published (and `direct` was not set). */
  | { readonly code: "digest_not_publishable"; readonly digest: string }
  /** The digest was never published for this project, so it cannot be rolled back to. */
  | { readonly code: "digest_not_published"; readonly digest: string }
  /**
   * The digest was published before but is no longer in the retention set (the current digest
   * plus the RELEASE_RETENTION_COUNT most recent ones), so its artifact may be gone.
   */
  | { readonly code: "digest_not_retained"; readonly digest: string };

export type ReleaseChangeResult =
  | {
      readonly ok: true;
      /** False when the digest was already current and nothing was written. */
      readonly changed: boolean;
      readonly release: CurrentRelease;
    }
  | { readonly ok: false; readonly error: ReleaseChangeError };

function assertProjectId(projectId: unknown): asserts projectId is string {
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
    throw new RangeError("projectId is not a valid identifier");
  }
}

function assertDigest(digest: unknown, name: string): asserts digest is string {
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) {
    throw new RangeError(`${name} must be 64 lowercase hex characters`);
  }
}

function assertExpected(expected: unknown): asserts expected is string | null {
  if (expected !== null) assertDigest(expected, "expectedCurrentDigest");
}

function assertDirect(direct: unknown): boolean {
  if (direct !== undefined && typeof direct !== "boolean") throw new RangeError("direct must be a boolean");
  return direct === true;
}

/** Thrown inside a transaction to roll it back after a dry run. */
class DryRunRollback extends Error {}

type Reader = Pick<StorageDb, "select">;

/** A transaction handle of the storage database (what `StorageDb.transaction` passes to its callback). */
export type ReleaseTx = Parameters<Parameters<StorageDb["transaction"]>[0]>[0];

/**
 * Digests kept for rollback and protected from deletion: the RELEASE_RETENTION_COUNT + 1
 * most recently appearing distinct digests in the project's history. The latest history row is
 * the pointer, so the current digest is always first. Shared by `isProtected` and rollback.
 */
function retainedDigests(db: Reader, projectId: string): string[] {
  return db
    .select({ digest: releaseHistory.digest })
    .from(releaseHistory)
    .where(eq(releaseHistory.projectId, projectId))
    .groupBy(releaseHistory.digest)
    .orderBy(desc(sql`max(${releaseHistory.seq})`))
    .limit(RELEASE_RETENTION_COUNT + 1)
    .all()
    .map((row) => row.digest);
}

/**
 * Production pointer and append-only release history, per project.
 *
 * A release is an immutable artifact digest. Publishing or rolling back only moves a pointer:
 * nothing is rebuilt, repackaged or copied, so the bytes served after a switch are exactly the
 * bytes that were previewed. A move appends one history row in an immediate transaction; the
 * schema (migration 0003) moves the pointer in the same statement via a trigger, so the pointer
 * always equals the latest row, and additionally enforces that the history is append-only and
 * that each row continues the previous one.
 *
 * Retention: re-selecting a previously published digest (rollback, or publishing it again) is
 * only allowed while it is in the retention set, which is also what `isProtected` reports.
 * That check runs under the same write lock as the move. A future garbage-collection step must
 * take that lock too (`BEGIN IMMEDIATE`) and evaluate `isProtected` inside it, otherwise it can
 * delete an artifact between a rollback's retention check and the pointer becoming live.
 *
 * Callers should verify that the artifact exists in the artifact store before publishing; this
 * store, like `PreviewStore`, does not read the artifact store.
 */
export class ReleaseStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: ReleaseStoreOptions = {}) {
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

  /**
   * Makes `digest` the live release. The digest must be referenced by a non-deleted preview of the
   * same project (expiry of the preview does not matter, only deletion) or have been published
   * before and still be in the retention set (`digest_not_retained` otherwise). If it is already
   * current, succeeds with `changed: false` and writes nothing, even when
   * `expectedCurrentDigest` is stale, so a retried publish whose first attempt landed succeeds.
   * Otherwise a mismatching `expectedCurrentDigest` returns `stale_current` and writes nothing.
   * With `direct: true` a digest that has no preview and was never published is accepted too and the history entry
   * is recorded with `source: "direct"`; everything else (staleness, retention) is checked exactly the same.
   */
  publish(input: PublishInput): ReleaseChangeResult {
    assertProjectId(input.projectId);
    assertDigest(input.digest, "digest");
    assertExpected(input.expectedCurrentDigest);
    return this.#move("publish", input.projectId, input.digest, input.expectedCurrentDigest, assertDirect(input.direct));
  }

  /**
   * Repoints production to a digest that was previously published for this project and is still
   * in the retention set. Same concurrency and idempotency rules as `publish`; a digest never
   * published returns `digest_not_published` (a merely previewed digest must go through
   * `publish`) and one that aged out of the retention set returns `digest_not_retained`.
   */
  rollback(input: RollbackInput): ReleaseChangeResult {
    assertProjectId(input.projectId);
    assertDigest(input.toDigest, "toDigest");
    assertExpected(input.expectedCurrentDigest);
    return this.#move("rollback", input.projectId, input.toDigest, input.expectedCurrentDigest, false);
  }

  /**
   * Same as `publish`, but inside the caller's immediate transaction `tx`, so the release move and another
   * write (the hosting supervisor's rollout status) commit or roll back together. Returns the same results;
   * a failed result writes nothing and does not abort `tx`.
   */
  publishIn(tx: ReleaseTx, input: PublishInput): ReleaseChangeResult {
    assertProjectId(input.projectId);
    assertDigest(input.digest, "digest");
    assertExpected(input.expectedCurrentDigest);
    return this.#moveIn(tx, "publish", input.projectId, input.digest, input.expectedCurrentDigest, assertDirect(input.direct));
  }

  /** Like `rollback`, inside the caller's transaction (see `publishIn`). */
  rollbackIn(tx: ReleaseTx, input: RollbackInput): ReleaseChangeResult {
    assertProjectId(input.projectId);
    assertDigest(input.toDigest, "toDigest");
    assertExpected(input.expectedCurrentDigest);
    return this.#moveIn(tx, "rollback", input.projectId, input.toDigest, input.expectedCurrentDigest, false);
  }

  /**
   * What `publish` or `rollback` would answer right now, without writing anything (the move runs in a
   * transaction that is rolled back). The hosting supervisor uses it to refuse an impossible rollout before it
   * starts a VM; the real move still re-checks everything inside its own transaction.
   */
  dryRun(action: ReleaseAction, input: ReleaseChangeInput & { readonly digest: string; readonly direct?: boolean }): ReleaseChangeResult {
    assertProjectId(input.projectId);
    assertDigest(input.digest, "digest");
    assertExpected(input.expectedCurrentDigest);
    const direct = action === "publish" && assertDirect(input.direct);
    let result: ReleaseChangeResult | undefined;
    try {
      this.#db.transaction(
        (tx) => {
          result = this.#moveIn(tx, action, input.projectId, input.digest, input.expectedCurrentDigest, direct);
          throw new DryRunRollback();
        },
        { behavior: "immediate" },
      );
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    return result as ReleaseChangeResult;
  }

  #move(
    action: ReleaseAction,
    projectId: string,
    digest: string,
    expected: string | null,
    direct: boolean,
  ): ReleaseChangeResult {
    return this.#db.transaction((tx) => this.#moveIn(tx, action, projectId, digest, expected, direct), { behavior: "immediate" });
  }

  #moveIn(
    tx: ReleaseTx,
    action: ReleaseAction,
    projectId: string,
    digest: string,
    expected: string | null,
    direct: boolean,
  ): ReleaseChangeResult {
        let source: ReleaseSource = "preview";
        const project = tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).get();
        if (!project) return { ok: false, error: { code: "project_not_found", projectId } };

        const pointer = tx
          .select()
          .from(productionPointers)
          .where(eq(productionPointers.projectId, projectId))
          .get();
        if (pointer?.digest === digest) {
          return {
            ok: true,
            changed: false,
            release: { projectId, digest, seq: pointer.historySeq, at: pointer.updatedAt },
          };
        }
        const current = pointer?.digest ?? null;
        if (current !== expected) return { ok: false, error: { code: "stale_current", current } };

        const everPublished =
          tx
            .select({ seq: releaseHistory.seq })
            .from(releaseHistory)
            .where(and(eq(releaseHistory.projectId, projectId), eq(releaseHistory.digest, digest)))
            .limit(1)
            .get() !== undefined;
        if (everPublished) {
          // Same query as isProtected. The current digest was handled above, so this is the
          // "previous N" window; a digest outside it may have had its artifact collected.
          if (!retainedDigests(tx, projectId).includes(digest)) {
            return { ok: false, error: { code: "digest_not_retained", digest } };
          }
        } else if (action === "rollback") {
          return { ok: false, error: { code: "digest_not_published", digest } };
        } else {
          const previewed =
            tx
              .select({ idHash: previews.idHash })
              .from(previews)
              .where(
                and(eq(previews.projectId, projectId), eq(previews.digest, digest), isNull(previews.deletedAt)),
              )
              .limit(1)
              .get() !== undefined;
          if (!previewed) {
            if (!direct) return { ok: false, error: { code: "digest_not_publishable", digest } };
            source = "direct";
          }
        }

        const at = this.#now();
        const last = tx
          .select({ seq: sql<number | null>`max(${releaseHistory.seq})` })
          .from(releaseHistory)
          .where(eq(releaseHistory.projectId, projectId))
          .get();
        const seq = (last?.seq ?? 0) + 1;
        // The pointer is moved by a trigger in the same statement; the store never writes it.
        tx.insert(releaseHistory)
          .values({ projectId, seq, digest, action, at, previousDigest: current, source })
          .run();
        const moved = tx
          .select()
          .from(productionPointers)
          .where(eq(productionPointers.projectId, projectId))
          .get();
        if (moved?.digest !== digest || moved.historySeq !== seq) {
          throw new StorageIntegrityError(`production pointer for ${projectId} did not follow release history`);
        }
        return { ok: true, changed: true, release: { projectId, digest, seq, at } };
  }

  /** Projects that have a live release (a production pointer), in id order. A project being deleted has none: its pointer stays as history only. */
  projectsWithRelease(): string[] {
    return this.#db
      .select({ projectId: productionPointers.projectId })
      .from(productionPointers)
      .where(this.#projectIsLive(productionPointers.projectId))
      .orderBy(productionPointers.projectId)
      .all()
      .map((row) => row.projectId);
  }

  /** The pointer of a project that is being deleted (or is deleted) is not a release: nothing may serve it. */
  #projectIsLive(column: typeof productionPointers.projectId) {
    return sql`NOT EXISTS (SELECT 1 FROM projects WHERE projects.id = ${column} AND projects.deleting_at IS NOT NULL)`;
  }

  /** The live release, or undefined when the project has none or is being deleted. Read fresh on every call. */
  current(projectId: string): CurrentRelease | undefined {
    assertProjectId(projectId);
    const row = this.#db
      .select()
      .from(productionPointers)
      .where(and(eq(productionPointers.projectId, projectId), this.#projectIsLive(productionPointers.projectId)))
      .get();
    return row ? { projectId, digest: row.digest, seq: row.historySeq, at: row.updatedAt } : undefined;
  }

  /**
   * Newest-first slice of the project's release history. `limit` defaults to
   * DEFAULT_HISTORY_LIMIT and may not exceed MAX_HISTORY_LIMIT; `beforeSeq` pages backwards.
   */
  history(
    projectId: string,
    options: { readonly limit?: number; readonly beforeSeq?: number } = {},
  ): readonly ReleaseHistoryEntry[] {
    assertProjectId(projectId);
    const limit = options.limit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      throw new RangeError(`limit must be an integer between 1 and ${MAX_HISTORY_LIMIT}`);
    }
    const { beforeSeq } = options;
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) {
      throw new RangeError("beforeSeq must be a positive integer");
    }
    const where =
      beforeSeq === undefined
        ? eq(releaseHistory.projectId, projectId)
        : and(eq(releaseHistory.projectId, projectId), lt(releaseHistory.seq, beforeSeq));
    return this.#db
      .select()
      .from(releaseHistory)
      .where(where)
      .orderBy(desc(releaseHistory.seq))
      .limit(limit)
      .all();
  }

  /**
   * True when `digest` is the project's live release (always, read from the pointer) or one of the
   * RELEASE_RETENTION_COUNT most recently published digests. A future deletion or
   * garbage-collection step must refuse to remove a protected artifact, and must call this
   * inside the same immediate write transaction as the deletion decision so it cannot race
   * a rollback. Previews are a separate reference and are not
   * considered here. Unknown projects and never-published digests are not protected.
   */
  isProtected(projectId: string, digest: string): boolean {
    assertProjectId(projectId);
    assertDigest(digest, "digest");
    const pointer = this.#db
      .select({ digest: productionPointers.digest })
      .from(productionPointers)
      .where(eq(productionPointers.projectId, projectId))
      .get();
    if (pointer?.digest === digest) return true;
    return retainedDigests(this.#db, projectId).includes(digest);
  }
}
