import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import {
  oauthAudit,
  oauthClients,
  oauthGrants,
  oauthPruneGate,
  oauthTokens,
  projects,
  type OAuthAuditEvent,
  type OAuthAuthMethod,
  type OAuthRevokeReason,
} from "./schema";
import { hashToken, type TokenScope } from "./token-store";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Access token lifetime. */
export const OAUTH_ACCESS_TTL_MS = HOUR_MS;
/** Refresh token lifetime; it slides on every rotation but never passes the grant's expiry. */
export const OAUTH_REFRESH_TTL_MS = 30 * DAY_MS;
/** Absolute grant lifetime (also a CHECK in migration 0008). */
export const OAUTH_GRANT_TTL_MS = 90 * DAY_MS;

const CLIENT_ID = /^mfc_[A-Za-z0-9_-]{22}$/;
const GRANT_ID = /^mfg_[A-Za-z0-9_-]{22}$/;
const ACCESS_SHAPE = /^mfat_[A-Za-z0-9_-]{43}$/;
const REFRESH_SHAPE = /^mfrt_[A-Za-z0-9_-]{43}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_REDIRECT_URIS_JSON = 10_000;
const MAX_CLIENT_NAME = 100;
const MAX_IP_BUCKET = 64;

export type { OAuthAuditEvent, OAuthAuthMethod, OAuthRevokeReason } from "./schema";

export type OAuthStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. Every expiry decision uses it. */
  readonly clock?: () => number;
  readonly accessTtlMs?: number;
  readonly refreshTtlMs?: number;
  readonly grantTtlMs?: number;
};

/** Optional request context recorded with an audit row. */
export type OAuthContext = {
  /** A coarse, non-identifying network bucket (at most 64 characters), never a raw address. */
  readonly ipBucket?: string;
};

export type OAuthGrantType = "authorization_code" | "refresh_token";

export type OAuthClient = {
  readonly clientId: string;
  readonly authMethod: OAuthAuthMethod;
  /** SHA-256 hex of the client secret; null iff `authMethod` is `none`. */
  readonly secretHash: string | null;
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  /** The grant types the client registered; refresh tokens exist only for a client that registered `refresh_token`. */
  readonly grantTypes: readonly OAuthGrantType[];
  readonly createdAt: number;
  readonly approvedAt: number | null;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
};

/** What `listClients` returns: everything except the secret hash. */
export type OAuthClientSummary = Omit<OAuthClient, "secretHash">;

export type RegisteredClient = {
  readonly clientId: string;
  /** Plaintext secret, returned exactly once; null for a public (`none`) client. */
  readonly clientSecret: string | null;
  readonly createdAt: number;
};

export type OAuthGrantSummary = {
  readonly id: string;
  readonly clientId: string;
  readonly scope: TokenScope;
  readonly resource: string;
  readonly createdAt: number;
  readonly expiresAt: number;
};

export type ApproveClientResult =
  | { readonly ok: true; readonly firstApproval: boolean }
  | { readonly ok: false; readonly error: "client_not_found" | "client_revoked" };

export type CreateGrantInput = {
  readonly clientId: string;
  readonly scope: TokenScope;
  /** The canonical MCP resource URL the grant is bound to; compared byte for byte. */
  readonly resource: string;
};

export type CreateGrantResult =
  | { readonly ok: true; readonly grantId: string; readonly expiresAt: number }
  | { readonly ok: false; readonly error: "client_not_found" | "client_not_approved" | "client_revoked" | "project_not_found" };

export type TokenPair = {
  /** Plaintext `mfat_` + 43 base64url characters. Returned once; only its SHA-256 is stored. */
  readonly accessToken: string;
  /** Plaintext `mfrt_` + 43 base64url characters, returned once; null for a client that did not register `refresh_token`. */
  readonly refreshToken: string | null;
  readonly accessExpiresAt: number;
  readonly refreshExpiresAt: number | null;
};

/** What a successful refresh returns: a client that can refresh always gets a new refresh token. */
export type RefreshedPair = TokenPair & { readonly refreshToken: string; readonly refreshExpiresAt: number };

export type IssuePairResult =
  | ({ readonly ok: true } & TokenPair)
  | { readonly ok: false; readonly error: "grant_not_found" | "grant_inactive" };

export type RotateRefreshError =
  | "invalid_token"
  | "expired"
  | "reuse"
  | "grant_inactive"
  | "client_revoked"
  | "client_mismatch"
  | "resource_mismatch"
  | "refresh_not_allowed";

export type RotateRefreshResult =
  | ({ readonly ok: true; readonly grantId: string } & RefreshedPair)
  | { readonly ok: false; readonly error: RotateRefreshError };

export type AuthenticatedAccess = {
  readonly grantId: string;
  readonly clientId: string;
  readonly scope: TokenScope;
  readonly expiresAt: number;
};

export type OAuthAuditInput = {
  readonly event: OAuthAuditEvent;
  readonly clientId?: string;
  readonly grantId?: string;
  readonly ipBucket?: string;
};

type Writer = Pick<StorageDb, "select" | "insert" | "update" | "delete">;

function randomId(prefix: string): string {
  return `${prefix}${randomBytes(16).toString("base64url")}`; // 16 bytes -> 22 base64url characters
}

function randomSecret(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`; // 32 bytes -> 43 base64url characters
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

const ALL_GRANT_TYPES: readonly OAuthGrantType[] = ["authorization_code", "refresh_token"];

function toClient(row: typeof oauthClients.$inferSelect): OAuthClient {
  return {
    clientId: row.clientId,
    authMethod: row.authMethod,
    secretHash: row.secretHash,
    clientName: row.clientName,
    redirectUris: JSON.parse(row.redirectUris) as string[],
    grantTypes: JSON.parse(row.grantTypes) as OAuthGrantType[],
    createdAt: row.createdAt,
    approvedAt: row.approvedAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  };
}

function summary(client: OAuthClient): OAuthClientSummary {
  const { secretHash: _secretHash, ...rest } = client;
  return rest;
}

/**
 * OAuth 2.1 authorization-server state for the remote MCP endpoint (migration 0008). Secrets (client
 * secrets, access and refresh tokens) are 256 random bits, returned once by the call that creates
 * them; only their SHA-256 is stored. Every time comparison uses the injected clock. Triggers in the
 * migration enforce the same invariants as this class, so a bug here cannot rewrite a client's
 * identity, un-revoke a grant, replay a refresh token or delete a live token.
 *
 * Methods that read then write run in one immediate transaction, so two requests presenting the same
 * refresh token cannot both rotate it.
 */
export class OAuthStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;
  readonly #accessTtl: number;
  readonly #refreshTtl: number;
  readonly #grantTtl: number;

  constructor(db: StorageDb, options: OAuthStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
    this.#accessTtl = positiveInteger(options.accessTtlMs ?? OAUTH_ACCESS_TTL_MS, "accessTtlMs");
    this.#refreshTtl = positiveInteger(options.refreshTtlMs ?? OAUTH_REFRESH_TTL_MS, "refreshTtlMs");
    this.#grantTtl = positiveInteger(options.grantTtlMs ?? OAUTH_GRANT_TTL_MS, "grantTtlMs");
    if (this.#grantTtl > OAUTH_GRANT_TTL_MS) throw new RangeError("grantTtlMs may not exceed 90 days");
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    }
    return now;
  }

  #audit(db: Writer, now: number, input: OAuthAuditInput): void {
    if (input.ipBucket !== undefined && (input.ipBucket.length < 1 || input.ipBucket.length > MAX_IP_BUCKET)) {
      throw new RangeError(`ipBucket must be 1 to ${MAX_IP_BUCKET} characters`);
    }
    db.insert(oauthAudit)
      .values({
        at: now,
        event: input.event,
        clientId: input.clientId ?? null,
        grantId: input.grantId ?? null,
        ipBucket: input.ipBucket ?? null,
      })
      .run();
  }

  /** Appends an audit row. The store audits its own state changes itself; this is for events only a caller can observe (consent, login). */
  audit(input: OAuthAuditInput): void {
    this.#audit(this.#db, this.#now(), input);
  }

  /**
   * Registers a client (dynamic client registration). It starts unapproved; an operator approves it
   * when they first consent. Redirect URI policy (schemes, loopback) is the caller's; the store only
   * bounds count and size. Throws `RangeError` on a malformed argument.
   */
  registerClient(
    input: {
      readonly authMethod: OAuthAuthMethod;
      readonly clientName: string;
      readonly redirectUris: readonly string[];
      /** Default: `authorization_code` and `refresh_token`. */
      readonly grantTypes?: readonly OAuthGrantType[];
    },
    context: OAuthContext = {},
  ): RegisteredClient {
    const { authMethod, clientName, redirectUris } = input;
    const grantTypes = input.grantTypes ?? ALL_GRANT_TYPES;
    if (
      !Array.isArray(grantTypes) ||
      grantTypes.length < 1 ||
      grantTypes.length > 2 ||
      new Set(grantTypes).size !== grantTypes.length ||
      !grantTypes.includes("authorization_code") ||
      !grantTypes.every((type) => type === "authorization_code" || type === "refresh_token")
    ) {
      throw new RangeError("grantTypes must be authorization_code, optionally with refresh_token");
    }
    if (authMethod !== "none" && authMethod !== "client_secret_post" && authMethod !== "client_secret_basic") {
      throw new RangeError("authMethod is not supported");
    }
    if (typeof clientName !== "string" || clientName.length < 1 || clientName.length > MAX_CLIENT_NAME || clientName.includes("\0")) {
      throw new RangeError(`clientName must be 1 to ${MAX_CLIENT_NAME} characters without NUL`);
    }
    if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > MAX_REDIRECT_URIS) {
      throw new RangeError(`redirectUris must hold 1 to ${MAX_REDIRECT_URIS} entries`);
    }
    for (const uri of redirectUris) {
      if (typeof uri !== "string" || uri.length < 1 || uri.length > MAX_REDIRECT_URI_LENGTH || uri.includes("\0")) {
        throw new RangeError(`every redirect URI must be 1 to ${MAX_REDIRECT_URI_LENGTH} characters without NUL`);
      }
    }
    const encoded = JSON.stringify(redirectUris);
    if (encoded.length > MAX_REDIRECT_URIS_JSON) throw new RangeError("redirectUris are too large");

    const clientId = randomId("mfc_");
    const clientSecret = authMethod === "none" ? null : randomSecret("mfcs_");
    const createdAt = this.#now();
    this.#db.transaction(
      (tx) => {
        tx.insert(oauthClients)
          .values({
            clientId,
            authMethod,
            secretHash: clientSecret === null ? null : hashToken(clientSecret),
            clientName,
            redirectUris: encoded,
            grantTypes: JSON.stringify(grantTypes),
            createdAt,
          })
          .run();
        this.#audit(tx, createdAt, { event: "client_registered", clientId, ...context });
      },
      { behavior: "immediate" },
    );
    return { clientId, clientSecret, createdAt };
  }

  /** The client, including revoked ones and its secret hash; undefined when unknown or malformed. */
  getClient(clientId: string): OAuthClient | undefined {
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return undefined;
    const row = this.#db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get();
    return row === undefined ? undefined : toClient(row);
  }

  /** Compares a presented client secret with the stored hash without leaking timing. False for public clients and unknown ids. */
  verifyClientSecret(clientId: string, secret: string): boolean {
    const client = this.getClient(clientId);
    if (client === undefined || client.secretHash === null || typeof secret !== "string") return false;
    const presented = Buffer.from(hashToken(secret), "hex");
    const stored = Buffer.from(client.secretHash, "hex");
    return presented.length === stored.length && timingSafeEqual(presented, stored);
  }

  /** Records the operator's first consent. Idempotent: a second call keeps the first approval time. */
  approveClient(clientId: string): ApproveClientResult {
    return this.#db.transaction(
      (tx): ApproveClientResult => {
        const row =
          typeof clientId === "string" && CLIENT_ID.test(clientId)
            ? tx.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get()
            : undefined;
        if (row === undefined) return { ok: false, error: "client_not_found" };
        if (row.revokedAt !== null) return { ok: false, error: "client_revoked" };
        if (row.approvedAt !== null) return { ok: true, firstApproval: false };
        tx.update(oauthClients)
          .set({ approvedAt: sql`max(${oauthClients.createdAt}, ${this.#now()})` })
          .where(eq(oauthClients.clientId, clientId))
          .run();
        return { ok: true, firstApproval: true };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Deletes clients that were registered before `olderThan` (epoch ms) and never approved, auditing
   * each. Approved clients are never deleted (a trigger enforces it). Returns how many were removed.
   */
  pruneUnapproved(olderThan: number): number {
    if (!Number.isSafeInteger(olderThan)) throw new RangeError("olderThan must be a safe integer of epoch milliseconds");
    const now = this.#now();
    return this.#db.transaction(
      (tx) => {
        const stale = tx
          .select({ clientId: oauthClients.clientId })
          .from(oauthClients)
          .where(and(isNull(oauthClients.approvedAt), lt(oauthClients.createdAt, olderThan)))
          .all();
        for (const { clientId } of stale) {
          tx.delete(oauthClients).where(and(eq(oauthClients.clientId, clientId), isNull(oauthClients.approvedAt))).run();
          this.#audit(tx, now, { event: "client_pruned", clientId });
        }
        return stale.length;
      },
      { behavior: "immediate" },
    );
  }

  /** Clients that are registered, not approved and not revoked (what dynamic registration caps). */
  countUnapproved(): number {
    return (
      this.#db
        .select({ n: count() })
        .from(oauthClients)
        .where(and(isNull(oauthClients.approvedAt), isNull(oauthClients.revokedAt)))
        .get()?.n ?? 0
    );
  }

  /** Clients that are approved and not revoked. */
  countApproved(): number {
    return (
      this.#db
        .select({ n: count() })
        .from(oauthClients)
        .where(and(isNotNull(oauthClients.approvedAt), isNull(oauthClients.revokedAt)))
        .get()?.n ?? 0
    );
  }

  /** Every client, newest first, without secrets. */
  listClients(): OAuthClientSummary[] {
    return this.#db
      .select()
      .from(oauthClients)
      .orderBy(desc(oauthClients.createdAt), desc(oauthClients.clientId))
      .all()
      .map((row) => summary(toClient(row)));
  }

  /** A grant's owner and revocation state, or undefined when unknown or malformed. */
  getGrant(grantId: string): { readonly id: string; readonly clientId: string; readonly revokedAt: number | null } | undefined {
    if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) return undefined;
    const row = this.#db
      .select({ id: oauthGrants.id, clientId: oauthGrants.clientId, revokedAt: oauthGrants.revokedAt })
      .from(oauthGrants)
      .where(eq(oauthGrants.id, grantId))
      .get();
    return row;
  }

  /** Grants that are neither revoked nor expired (newest first, at most 500), without any token. */
  listActiveGrants(): OAuthGrantSummary[] {
    const now = this.#now();
    return this.#db
      .select()
      .from(oauthGrants)
      .where(and(isNull(oauthGrants.revokedAt), sql`${oauthGrants.expiresAt} > ${now}`))
      .orderBy(desc(oauthGrants.createdAt), desc(oauthGrants.id))
      .limit(500)
      .all()
      .map((row) => ({
        id: row.id,
        clientId: row.clientId,
        scope: row.scopeKind === "admin" || row.projectId === null ? { kind: "admin" as const } : { kind: "project" as const, projectId: row.projectId },
        resource: row.resource,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
      }));
  }

  /** Creates the operator's grant for an approved client. It expires after the grant lifetime, absolutely. */
  createGrant(input: CreateGrantInput): CreateGrantResult {
    const { clientId, scope, resource } = input;
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return { ok: false, error: "client_not_found" };
    if (typeof resource !== "string" || resource.length < 1 || resource.length > 512 || resource.includes("\0")) {
      throw new RangeError("resource must be 1 to 512 characters without NUL");
    }
    if (scope.kind === "project" && !PROJECT_ID.test(scope.projectId)) throw new RangeError("projectId is not a valid identifier");
    const now = this.#now();
    return this.#db.transaction(
      (tx): CreateGrantResult => {
        const client = tx.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get();
        if (client === undefined) return { ok: false, error: "client_not_found" };
        if (client.revokedAt !== null) return { ok: false, error: "client_revoked" };
        if (client.approvedAt === null) return { ok: false, error: "client_not_approved" };
        if (scope.kind === "project") {
          const project = tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, scope.projectId), isNull(projects.deletingAt))).get();
          if (project === undefined) return { ok: false, error: "project_not_found" };
        }
        const grantId = randomId("mfg_");
        const expiresAt = now + this.#grantTtl;
        tx.insert(oauthGrants)
          .values({
            id: grantId,
            clientId,
            scopeKind: scope.kind,
            projectId: scope.kind === "project" ? scope.projectId : null,
            resource,
            createdAt: now,
            expiresAt,
          })
          .run();
        return { ok: true, grantId, expiresAt };
      },
      { behavior: "immediate" },
    );
  }

  /** Inserts a fresh access/refresh pair for a grant that is known to be usable at `now`. */
  #insertPair(tx: Writer, grantId: string, grantExpiresAt: number, now: number, withRefresh: true): RefreshedPair;
  #insertPair(tx: Writer, grantId: string, grantExpiresAt: number, now: number, withRefresh: boolean): TokenPair;
  #insertPair(tx: Writer, grantId: string, grantExpiresAt: number, now: number, withRefresh: boolean): TokenPair {
    const accessToken = randomSecret("mfat_");
    const accessExpiresAt = Math.min(now + this.#accessTtl, grantExpiresAt);
    tx.insert(oauthTokens)
      .values({ tokenHash: hashToken(accessToken), grantId, kind: "access", createdAt: now, expiresAt: accessExpiresAt })
      .run();
    if (!withRefresh) return { accessToken, refreshToken: null, accessExpiresAt, refreshExpiresAt: null };
    const refreshToken = randomSecret("mfrt_");
    const refreshExpiresAt = Math.min(now + this.#refreshTtl, grantExpiresAt);
    tx.insert(oauthTokens)
      .values({ tokenHash: hashToken(refreshToken), grantId, kind: "refresh", createdAt: now, expiresAt: refreshExpiresAt })
      .run();
    return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt };
  }

  #touchClient(tx: Writer, clientId: string, now: number): void {
    tx.update(oauthClients)
      .set({ lastUsedAt: sql`max(${oauthClients.createdAt}, coalesce(${oauthClients.lastUsedAt}, 0), ${now})` })
      .where(and(eq(oauthClients.clientId, clientId), isNull(oauthClients.revokedAt)))
      .run();
  }

  /** Issues the first access/refresh pair of a grant (the authorization-code exchange). Plaintext tokens are returned once. */
  issuePair(grantId: string, context: OAuthContext = {}): IssuePairResult {
    if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) return { ok: false, error: "grant_not_found" };
    const now = this.#now();
    return this.#db.transaction(
      (tx): IssuePairResult => {
        const row = tx
          .select({
            expiresAt: oauthGrants.expiresAt,
            revokedAt: oauthGrants.revokedAt,
            clientId: oauthGrants.clientId,
            clientRevokedAt: oauthClients.revokedAt,
            grantTypes: oauthClients.grantTypes,
          })
          .from(oauthGrants)
          .innerJoin(oauthClients, eq(oauthClients.clientId, oauthGrants.clientId))
          .where(eq(oauthGrants.id, grantId))
          .get();
        if (row === undefined) return { ok: false, error: "grant_not_found" };
        if (row.revokedAt !== null || row.expiresAt <= now || row.clientRevokedAt !== null) {
          return { ok: false, error: "grant_inactive" };
        }
        const refreshable = (JSON.parse(row.grantTypes) as string[]).includes("refresh_token");
        const pair = this.#insertPair(tx, grantId, row.expiresAt, now, refreshable);
        this.#touchClient(tx, row.clientId, now);
        this.#audit(tx, now, { event: "token_issued", clientId: row.clientId, grantId, ...context });
        return { ok: true, ...pair };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * The grant behind a live access token, or undefined. Valid only when the token is an access token
   * that has not expired, its grant is neither revoked nor expired, its client is not revoked, and
   * the grant's resource equals `resource` exactly. Every failure looks the same to the caller.
   */
  authenticateAccess(secret: string, resource: string): AuthenticatedAccess | undefined {
    if (typeof secret !== "string" || !ACCESS_SHAPE.test(secret) || typeof resource !== "string") return undefined;
    const now = this.#now();
    const row = this.#db
      .select({
        tokenExpiresAt: oauthTokens.expiresAt,
        grantId: oauthGrants.id,
        clientId: oauthGrants.clientId,
        scopeKind: oauthGrants.scopeKind,
        projectId: oauthGrants.projectId,
        resource: oauthGrants.resource,
        grantExpiresAt: oauthGrants.expiresAt,
        grantRevokedAt: oauthGrants.revokedAt,
        clientRevokedAt: oauthClients.revokedAt,
      })
      .from(oauthTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
      .innerJoin(oauthClients, eq(oauthClients.clientId, oauthGrants.clientId))
      .where(and(eq(oauthTokens.tokenHash, hashToken(secret)), eq(oauthTokens.kind, "access")))
      .get();
    if (row === undefined) return undefined;
    if (row.tokenExpiresAt <= now || row.grantExpiresAt <= now) return undefined;
    if (row.grantRevokedAt !== null || row.clientRevokedAt !== null) return undefined;
    if (row.resource !== resource) return undefined;
    let scope: TokenScope;
    if (row.scopeKind === "admin") scope = { kind: "admin" };
    else if (row.projectId !== null) scope = { kind: "project", projectId: row.projectId };
    else return undefined;
    return {
      grantId: row.grantId,
      clientId: row.clientId,
      scope,
      expiresAt: Math.min(row.tokenExpiresAt, row.grantExpiresAt),
    };
  }

  /**
   * Audit rows at or after `since` with one of `events`, oldest first. Lets a caller rebuild
   * in-memory throttle state after a restart.
   */
  recentAudit(
    since: number,
    events: readonly OAuthAuditEvent[],
  ): { readonly at: number; readonly event: OAuthAuditEvent; readonly ipBucket: string | null }[] {
    if (!Number.isSafeInteger(since) || events.length === 0) return [];
    return this.#db
      .select({ at: oauthAudit.at, event: oauthAudit.event, ipBucket: oauthAudit.ipBucket })
      .from(oauthAudit)
      .where(and(gte(oauthAudit.at, since), inArray(oauthAudit.event, [...events])))
      .orderBy(asc(oauthAudit.id))
      .all();
  }

  /** The id of the newest `unlock` audit row, or 0. Cheap enough to check on every login request. */
  latestUnlockId(): number {
    return (
      this.#db
        .select({ id: sql<number>`max(${oauthAudit.id})` })
        .from(oauthAudit)
        .where(eq(oauthAudit.event, "unlock"))
        .get()?.id ?? 0
    );
  }

  /**
   * RFC 7009: revokes the grant behind an access or refresh token, but only when `clientId` is the
   * client the grant was issued to (reason `client`). Returns true when a live grant was revoked;
   * unknown tokens, other clients' tokens and already-revoked grants all return false, and the
   * caller must not let that difference show.
   */
  revokeByToken(secret: string, clientId: string, context: OAuthContext = {}): boolean {
    if (typeof secret !== "string" || !(ACCESS_SHAPE.test(secret) || REFRESH_SHAPE.test(secret))) return false;
    const now = this.#now();
    return this.#db.transaction(
      (tx) => {
        const row = tx
          .select({ grantId: oauthGrants.id, grantClientId: oauthGrants.clientId })
          .from(oauthTokens)
          .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
          .where(eq(oauthTokens.tokenHash, hashToken(secret)))
          .get();
        if (row === undefined || row.grantClientId !== clientId) return false;
        return this.#revokeGrantIn(tx, row.grantId, row.grantClientId, "client", now, context);
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Redeems a refresh token for a new pair and marks it used, in one immediate transaction. The new
   * refresh token slides 30 days from now but never passes the grant's expiry. Presenting a refresh
   * token that was already used while it is still unexpired is theft or a replay: the grant is
   * revoked (`refresh_reuse`), which also kills every access token it issued, and the call fails with
   * `reuse`. A client or resource mismatch is rejected without consuming the token.
   */
  rotateRefresh(secret: string, clientId: string, resource: string, context: OAuthContext = {}): RotateRefreshResult {
    if (typeof secret !== "string" || !REFRESH_SHAPE.test(secret)) return { ok: false, error: "invalid_token" };
    const now = this.#now();
    return this.#db.transaction(
      (tx): RotateRefreshResult => {
        const row = tx
          .select({
            tokenHash: oauthTokens.tokenHash,
            tokenCreatedAt: oauthTokens.createdAt,
            tokenExpiresAt: oauthTokens.expiresAt,
            usedAt: oauthTokens.usedAt,
            grantId: oauthGrants.id,
            grantClientId: oauthGrants.clientId,
            grantResource: oauthGrants.resource,
            grantExpiresAt: oauthGrants.expiresAt,
            grantRevokedAt: oauthGrants.revokedAt,
            clientRevokedAt: oauthClients.revokedAt,
            grantTypes: oauthClients.grantTypes,
          })
          .from(oauthTokens)
          .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
          .innerJoin(oauthClients, eq(oauthClients.clientId, oauthGrants.clientId))
          .where(and(eq(oauthTokens.tokenHash, hashToken(secret)), eq(oauthTokens.kind, "refresh")))
          .get();
        if (row === undefined) return { ok: false, error: "invalid_token" };
        if (row.tokenExpiresAt <= now) return { ok: false, error: "expired" };
        if (row.usedAt !== null) {
          if (row.grantRevokedAt === null) this.#revokeGrantIn(tx, row.grantId, row.grantClientId, "refresh_reuse", now, context);
          this.#audit(tx, now, { event: "refresh_reuse", clientId: row.grantClientId, grantId: row.grantId, ...context });
          return { ok: false, error: "reuse" };
        }
        if (row.grantRevokedAt !== null || row.grantExpiresAt <= now) return { ok: false, error: "grant_inactive" };
        if (row.clientRevokedAt !== null) return { ok: false, error: "client_revoked" };
        if (row.grantClientId !== clientId) return { ok: false, error: "client_mismatch" };
        // Only a client that registered refresh_token may refresh, whatever rows exist.
        if (!(JSON.parse(row.grantTypes) as string[]).includes("refresh_token")) return { ok: false, error: "refresh_not_allowed" };
        if (row.grantResource !== resource) return { ok: false, error: "resource_mismatch" };

        const marked = tx
          .update(oauthTokens)
          .set({ usedAt: sql`max(${oauthTokens.createdAt}, ${now})` })
          .where(and(eq(oauthTokens.tokenHash, row.tokenHash), isNull(oauthTokens.usedAt)))
          .returning({ tokenHash: oauthTokens.tokenHash })
          .all();
        if (marked.length !== 1) return { ok: false, error: "reuse" }; // unreachable inside an immediate transaction
        const pair = this.#insertPair(tx, row.grantId, row.grantExpiresAt, now, true);
        this.#touchClient(tx, row.grantClientId, now);
        this.#audit(tx, now, { event: "token_refreshed", clientId: row.grantClientId, grantId: row.grantId, ...context });
        return { ok: true, grantId: row.grantId, ...pair };
      },
      { behavior: "immediate" },
    );
  }

  #revokeGrantIn(tx: Writer, grantId: string, clientId: string, reason: OAuthRevokeReason, now: number, context: OAuthContext): boolean {
    const revoked = tx
      .update(oauthGrants)
      .set({ revokedAt: sql`max(${oauthGrants.createdAt}, ${now})`, revokeReason: reason })
      .where(and(eq(oauthGrants.id, grantId), isNull(oauthGrants.revokedAt)))
      .returning({ id: oauthGrants.id })
      .all();
    if (revoked.length === 0) return false;
    this.#audit(tx, now, { event: "grant_revoked", clientId, grantId, ...context });
    return true;
  }

  /** Revokes a grant (terminal). True only when it was live; its tokens stop authenticating at once. */
  revokeGrant(grantId: string, reason: OAuthRevokeReason, context: OAuthContext = {}): boolean {
    if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) return false;
    const now = this.#now();
    return this.#db.transaction(
      (tx) => {
        const grant = tx.select({ clientId: oauthGrants.clientId }).from(oauthGrants).where(eq(oauthGrants.id, grantId)).get();
        return grant === undefined ? false : this.#revokeGrantIn(tx, grantId, grant.clientId, reason, now, context);
      },
      { behavior: "immediate" },
    );
  }

  /** Revokes every live grant scoped to one project (a project deletion), as `operator`. Returns how many were live. Idempotent. */
  revokeGrantsForProject(projectId: string, context: OAuthContext = {}): number {
    const now = this.#now();
    return this.#db.transaction(
      (tx) => {
        const live = tx
          .select({ id: oauthGrants.id, clientId: oauthGrants.clientId })
          .from(oauthGrants)
          .where(and(eq(oauthGrants.projectId, projectId), isNull(oauthGrants.revokedAt)))
          .all();
        let revoked = 0;
        for (const grant of live) if (this.#revokeGrantIn(tx, grant.id, grant.clientId, "operator", now, context)) revoked += 1;
        return revoked;
      },
      { behavior: "immediate" },
    );
  }

  /** Revokes a client (terminal) and every live grant of it as `client_revoked`. True only when the client was not revoked yet. */
  revokeClient(clientId: string, context: OAuthContext = {}): boolean {
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return false;
    const now = this.#now();
    return this.#db.transaction(
      (tx) => {
        const revoked = tx
          .update(oauthClients)
          .set({ revokedAt: sql`max(${oauthClients.createdAt}, ${now})` })
          .where(and(eq(oauthClients.clientId, clientId), isNull(oauthClients.revokedAt)))
          .returning({ clientId: oauthClients.clientId })
          .all();
        if (revoked.length === 0) return false;
        this.#audit(tx, now, { event: "client_revoked", clientId, ...context });
        const live = tx
          .select({ id: oauthGrants.id })
          .from(oauthGrants)
          .where(and(eq(oauthGrants.clientId, clientId), isNull(oauthGrants.revokedAt)))
          .all();
        for (const { id } of live) this.#revokeGrantIn(tx, id, clientId, "client_revoked", now, context);
        return true;
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Deletes tokens whose expiry has passed by this store's clock, access and refresh alike (a used
   * refresh token is kept until then so its replay is still detected). The migration's delete trigger
   * refuses any other deletion; it is armed with this store's clock for this transaction only.
   */
  pruneExpiredTokens(): number {
    const now = this.#now();
    return this.#db.transaction(
      (tx) => {
        tx.update(oauthPruneGate).set({ now }).where(eq(oauthPruneGate.id, 1)).run();
        const removed = tx
          .delete(oauthTokens)
          .where(lte(oauthTokens.expiresAt, now))
          .returning({ tokenHash: oauthTokens.tokenHash })
          .all().length;
        tx.update(oauthPruneGate).set({ now: 0 }).where(eq(oauthPruneGate.id, 1)).run();
        return removed;
      },
      { behavior: "immediate" },
    );
  }
}
