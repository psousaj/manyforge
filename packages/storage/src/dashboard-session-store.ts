import { createHash, randomBytes } from "node:crypto";
import { and, asc, count, eq, gt, isNull, lte, or, isNotNull, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { dashboardSessions } from "./schema";

/** The cookie value: 256 random bits as 43 base64url characters. */
const SESSION_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** Absolute lifetime of an operator dashboard session. */
export const DASHBOARD_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Live sessions kept at once; a newer login revokes the oldest beyond it. */
export const DASHBOARD_MAX_LIVE_SESSIONS = 10;

export type DashboardSessionStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. Every expiry decision uses it. */
  readonly clock?: () => number;
  /** Defaults to {@link DASHBOARD_SESSION_TTL_MS}. */
  readonly ttlMs?: number;
  /** Defaults to {@link DASHBOARD_MAX_LIVE_SESSIONS}. */
  readonly maxLive?: number;
};

export type CreatedDashboardSession = {
  /** The cookie value, returned exactly once; only its SHA-256 is stored. */
  readonly secret: string;
  readonly expiresAt: number;
};

const hashSecret = (secret: string): string => createHash("sha256").update(secret, "utf8").digest("hex");

/**
 * Operator dashboard sessions. A session id is 256 random bits, returned once by the call that creates it; only its SHA-256 is stored
 * (a plain hash is right for a high-entropy secret), so a database read cannot be replayed as a credential, and a session survives a
 * restart. A session has an absolute expiry (no sliding): it ends at `expiresAt`, by `revoke`, or when a newer login needs room.
 * Whether the caller proved the operator password is the caller's business: the store only keeps sessions.
 */
export class DashboardSessionStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;
  readonly #ttlMs: number;
  readonly #maxLive: number;

  constructor(db: StorageDb, options: DashboardSessionStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
    this.#ttlMs = options.ttlMs ?? DASHBOARD_SESSION_TTL_MS;
    this.#maxLive = options.maxLive ?? DASHBOARD_MAX_LIVE_SESSIONS;
    if (!Number.isSafeInteger(this.#ttlMs) || this.#ttlMs < 1) throw new RangeError("ttlMs must be a positive integer");
    if (!Number.isSafeInteger(this.#maxLive) || this.#maxLive < 1) throw new RangeError("maxLive must be a positive integer");
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    return now;
  }

  /**
   * Starts a session. In one immediate transaction: expired and revoked rows are deleted, and when `maxLive` sessions are live the oldest
   * are revoked so that at most `maxLive` are live afterwards (a login needs the password, so this cannot be used to lock the operator out).
   */
  create(): CreatedDashboardSession {
    const secret = randomBytes(32).toString("base64url");
    const now = this.#now();
    const expiresAt = now + this.#ttlMs;
    this.#db.transaction(
      (tx) => {
        tx.delete(dashboardSessions).where(or(lte(dashboardSessions.expiresAt, now), isNotNull(dashboardSessions.revokedAt))).run();
        const live = tx
          .select({ idHash: dashboardSessions.idHash })
          .from(dashboardSessions)
          .where(and(isNull(dashboardSessions.revokedAt), gt(dashboardSessions.expiresAt, now)))
          .orderBy(asc(dashboardSessions.createdAt), asc(dashboardSessions.idHash))
          .all();
        const excess = live.length - (this.#maxLive - 1);
        for (const row of excess > 0 ? live.slice(0, excess) : []) {
          tx.update(dashboardSessions).set({ revokedAt: sql`max(${dashboardSessions.createdAt}, ${now})` }).where(eq(dashboardSessions.idHash, row.idHash)).run();
        }
        tx.insert(dashboardSessions).values({ idHash: hashSecret(secret), createdAt: now, expiresAt }).run();
      },
      { behavior: "immediate" },
    );
    return { secret, expiresAt };
  }

  /** The expiry (epoch ms) of the live session with this cookie value, or `undefined` for a malformed, unknown, expired or revoked one. */
  authenticate(secret: string): { readonly expiresAt: number } | undefined {
    if (typeof secret !== "string" || !SESSION_SECRET.test(secret)) return undefined;
    const row = this.#db
      .select({ expiresAt: dashboardSessions.expiresAt })
      .from(dashboardSessions)
      .where(and(eq(dashboardSessions.idHash, hashSecret(secret)), isNull(dashboardSessions.revokedAt), gt(dashboardSessions.expiresAt, this.#now())))
      .get();
    return row === undefined ? undefined : { expiresAt: row.expiresAt };
  }

  /** Ends the session. True only when a live one was revoked; idempotent. */
  revoke(secret: string): boolean {
    if (typeof secret !== "string" || !SESSION_SECRET.test(secret)) return false;
    const now = this.#now();
    return (
      this.#db
        .update(dashboardSessions)
        .set({ revokedAt: sql`max(${dashboardSessions.createdAt}, ${now})` })
        .where(and(eq(dashboardSessions.idHash, hashSecret(secret)), isNull(dashboardSessions.revokedAt), gt(dashboardSessions.expiresAt, now)))
        .returning({ idHash: dashboardSessions.idHash })
        .all().length > 0
    );
  }

  /** Revokes every live session (for example when the operator password is considered compromised). Returns how many were live. */
  revokeAll(): number {
    const now = this.#now();
    return this.#db
      .update(dashboardSessions)
      .set({ revokedAt: sql`max(${dashboardSessions.createdAt}, ${now})` })
      .where(and(isNull(dashboardSessions.revokedAt), gt(dashboardSessions.expiresAt, now)))
      .returning({ idHash: dashboardSessions.idHash })
      .all().length;
  }

  /** How many sessions are live right now. */
  countLive(): number {
    return (
      this.#db
        .select({ n: count() })
        .from(dashboardSessions)
        .where(and(isNull(dashboardSessions.revokedAt), gt(dashboardSessions.expiresAt, this.#now())))
        .get()?.n ?? 0
    );
  }
}
