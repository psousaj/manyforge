import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { apiTokens, projects } from "./schema";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** `mfk_` + 43 base64url characters (256 random bits). */
const TOKEN_SHAPE = /^mfk_[A-Za-z0-9_-]{43}$/;

export type TokenScope =
  | { readonly kind: "admin" }
  | { readonly kind: "project"; readonly projectId: string };

export type TokenStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. */
  readonly clock?: () => number;
};

export type IssueProjectTokenResult =
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly error: { readonly code: "project_not_found"; readonly projectId: string } };

export function hashToken(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function generateSecret(): string {
  return `mfk_${randomBytes(32).toString("base64url")}`;
}

/**
 * Bearer API tokens. A secret is 256 random bits, returned exactly once by the call that creates
 * it; only its SHA-256 is stored, so a database read cannot be replayed as a credential. The
 * secret is high-entropy, so a plain hash (no salt or stretching) is appropriate, and lookup by
 * hash does not depend on comparing attacker-influenced bytes in application code.
 *
 * A token has one scope: `admin` (may create projects) or one project. Revocation is recorded
 * with a timestamp directly in SQL (`revoked_at`); there is no revocation API yet. Rows are never
 * deleted or re-pointed (migration 0004).
 */
export class TokenStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: TokenStoreOptions = {}) {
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

  /** True when at least one non-revoked admin token exists. */
  hasAdmin(): boolean {
    return (
      this.#db
        .select({ tokenHash: apiTokens.tokenHash })
        .from(apiTokens)
        .where(and(eq(apiTokens.scope, "admin"), isNull(apiTokens.revokedAt)))
        .limit(1)
        .get() !== undefined
    );
  }

  /**
   * Creates an admin token only when no live admin token exists, in one immediate transaction so
   * two processes starting together cannot both bootstrap. Returns the plaintext secret once, or
   * `undefined` when an admin already exists.
   */
  createAdminTokenIfNone(): string | undefined {
    return this.#db.transaction(
      (tx) => {
        const existing = tx
          .select({ tokenHash: apiTokens.tokenHash })
          .from(apiTokens)
          .where(and(eq(apiTokens.scope, "admin"), isNull(apiTokens.revokedAt)))
          .limit(1)
          .get();
        if (existing) return undefined;
        const secret = generateSecret();
        tx.insert(apiTokens)
          .values({ tokenHash: hashToken(secret), scope: "admin", projectId: null, createdAt: this.#now() })
          .run();
        return secret;
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Issues a token scoped to one existing project. A plain insert (no nested transaction), so it
   * can run inside a caller-owned transaction together with project creation.
   */
  issueProjectToken(projectId: string): IssueProjectTokenResult {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
      throw new RangeError("projectId is not a valid identifier");
    }
    const project = this.#db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).get();
    if (!project) return { ok: false, error: { code: "project_not_found", projectId } };
    const secret = generateSecret();
    this.#db
      .insert(apiTokens)
      .values({ tokenHash: hashToken(secret), scope: "project", projectId, createdAt: this.#now() })
      .run();
    return { ok: true, secret };
  }

  /**
   * Records revocation of the token with this secret. True only when a live token was revoked.
   * Used by the bootstrap to take back a token that could not be shown to the operator.
   */
  revoke(secret: string): boolean {
    if (typeof secret !== "string" || !TOKEN_SHAPE.test(secret)) return false;
    return (
      this.#db
        .update(apiTokens)
        // Never before creation, even if the clock stepped backwards (a CHECK enforces it).
        .set({ revokedAt: sql`max(${apiTokens.createdAt}, ${this.#now()})` })
        .where(and(eq(apiTokens.tokenHash, hashToken(secret)), isNull(apiTokens.revokedAt)))
        .returning({ tokenHash: apiTokens.tokenHash })
        .all().length > 0
    );
  }

  /** Revokes every live token scoped to the project (a project deletion). Returns how many were live. Idempotent. */
  revokeForProject(projectId: string): number {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) throw new RangeError("projectId is not a valid identifier");
    return this.#db
      .update(apiTokens)
      .set({ revokedAt: sql`max(${apiTokens.createdAt}, ${this.#now()})` })
      .where(and(eq(apiTokens.projectId, projectId), isNull(apiTokens.revokedAt)))
      .returning({ tokenHash: apiTokens.tokenHash })
      .all().length;
  }

  /** The scope of a live token, or undefined for malformed, unknown or revoked secrets. */
  authenticate(secret: string): TokenScope | undefined {
    if (typeof secret !== "string" || !TOKEN_SHAPE.test(secret)) return undefined;
    const row = this.#db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hashToken(secret))).get();
    if (!row || row.revokedAt !== null) return undefined;
    if (row.scope === "admin") return { kind: "admin" };
    return row.projectId === null ? undefined : { kind: "project", projectId: row.projectId };
  }
}
