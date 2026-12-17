import { randomBytes, randomUUID } from "node:crypto";
import { clientOf, type StorageDb } from "./database";

/**
 * Customer-owned host names of a project's production site (issue #15, ADR 0013, migration 0015).
 *
 * A row is a claim on a host name. It moves forward only (`pending_verification` -> `verifying` -> `active`, any of those
 * -> `failed` -> `removed`; the database refuses any other move) and is never deleted: `removed` is a tombstone. Every
 * write is a compare-and-set on the current state and reports whether it applied, so a stale writer (a slow reconciler
 * tick against a request that already removed the domain) never overwrites what a newer one recorded. All text a client
 * can see here is a fixed code; a provider's own messages never reach this table.
 *
 * Routing reads only `active` rows (`routable`); the claim on a name starts at `verifying`, when its owner proved control
 * of the DNS zone, and the unique index on that state makes the first proof win.
 */

export const DOMAIN_MODES = ["serve", "redirect"] as const;
export type DomainMode = (typeof DOMAIN_MODES)[number];
export const DOMAIN_STATES = ["pending_verification", "verifying", "active", "failed", "removed"] as const;
export type DomainState = (typeof DOMAIN_STATES)[number];
export const DOMAIN_FAILURE_REASONS = [
  "verification_expired",
  "activation_timeout",
  "dns_moved",
  "provider_blocked",
  "claimed_elsewhere",
] as const;
export type DomainFailureReason = (typeof DOMAIN_FAILURE_REASONS)[number];
export const DOMAIN_PROVIDERS = ["cloudflare", "caddy"] as const;
export type DomainProviderName = (typeof DOMAIN_PROVIDERS)[number];

export type DomainRecord = {
  readonly id: string;
  readonly projectId: string;
  readonly hostname: string;
  readonly mode: DomainMode;
  readonly isPrimary: boolean;
  readonly state: DomainState;
  readonly failureReason: DomainFailureReason | null;
  /** Public by design: the value the customer publishes at `_manyforge.<hostname>` (`mf-verify=<token>`). */
  readonly txtToken: string;
  readonly provider: DomainProviderName;
  readonly providerHostnameId: string | null;
  readonly providerStatus: string | null;
  readonly sslStatus: string | null;
  /** The provider still has to confirm the deletion of this row's hostname. */
  readonly cleanupPending: boolean;
  /** Since when the provider has reported this active domain unhealthy (`moved`, `blocked`), or null. */
  readonly unhealthySince: number | null;
  readonly createdAt: number;
  readonly verifiedAt: number | null;
  readonly activatedAt: number | null;
  readonly lastCheckedAt: number | null;
  readonly nextCheckAt: number | null;
  readonly removedAt: number | null;
  readonly updatedAt: number;
};

export type DomainAddInput = {
  readonly projectId: string;
  readonly hostname: string;
  /** A project's first domain becomes its primary unless it says otherwise; later ones never do (see `primary`). */
  readonly primary?: boolean;
  readonly provider: DomainProviderName;
  /** Domains a project may hold (every state but `removed`). */
  readonly maxPerProject: number;
  /** Domains the whole installation may hold (every state but `removed`). */
  readonly maxTotal: number;
  /** When the first check should run (epoch ms); defaults to now. */
  readonly nextCheckAt?: number;
};

export type DomainAddResult =
  | { readonly ok: true; readonly created: boolean; readonly domain: DomainRecord }
  | {
      readonly ok: false;
      readonly error:
        | { readonly code: "project_not_found" }
        /** Another project already proved control of this name (`verifying` or `active`). */
        | { readonly code: "domain_taken" }
        | { readonly code: "domain_limit"; readonly scope: "project" | "global" }
        /** `primary: true` was asked for but the project already has a primary; promote with `setPrimary`. */
        | { readonly code: "primary_exists" };
    };

export type DomainVerifiedResult =
  | { readonly ok: true; readonly domain: DomainRecord; readonly failedClaims: readonly DomainRecord[] }
  | { readonly ok: false; readonly error: { readonly code: "not_pending" } | { readonly code: "claimed_elsewhere"; readonly domain: DomainRecord } };

export type DomainSetPrimaryResult =
  | { readonly ok: true; readonly domain: DomainRecord }
  | { readonly ok: false; readonly error: { readonly code: "not_found" } | { readonly code: "not_active" } };

export type DomainStoreOptions = { readonly clock?: () => number };

type Row = Record<string, unknown>;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STATUS = /^[a-z0-9_]{1,40}$/;
const LIVE_STATES = "('pending_verification', 'verifying', 'active')";

function recordOf(row: Row): DomainRecord {
  const optional = (value: unknown): number | null => (value === null || value === undefined ? null : (value as number));
  return Object.freeze({
    id: row.id as string,
    projectId: row.project_id as string,
    hostname: row.hostname as string,
    mode: row.mode as DomainMode,
    isPrimary: row.is_primary === 1,
    state: row.state as DomainState,
    failureReason: (row.failure_reason as DomainFailureReason | null) ?? null,
    txtToken: row.txt_token as string,
    provider: row.provider as DomainProviderName,
    providerHostnameId: (row.provider_hostname_id as string | null) ?? null,
    providerStatus: (row.provider_status as string | null) ?? null,
    sslStatus: (row.ssl_status as string | null) ?? null,
    cleanupPending: row.cleanup_pending === 1,
    unhealthySince: optional(row.unhealthy_since),
    createdAt: row.created_at as number,
    verifiedAt: optional(row.verified_at),
    activatedAt: optional(row.activated_at),
    lastCheckedAt: optional(row.last_checked_at),
    nextCheckAt: optional(row.next_check_at),
    removedAt: optional(row.removed_at),
    updatedAt: row.updated_at as number,
  });
}

function check(ok: boolean, message: string): void {
  if (!ok) throw new RangeError(message);
}

type Db = ReturnType<typeof clientOf>;

export class DomainStore {
  readonly #sqlite: Db;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: DomainStoreOptions = {}) {
    this.#sqlite = clientOf(db);
    this.#clock = options.clock ?? Date.now;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    return now;
  }

  #one(sql: string, ...params: Array<string | number | null>): DomainRecord | undefined {
    const row = this.#sqlite.query<Row, Array<string | number | null>>(sql).get(...params);
    return row === null || row === undefined ? undefined : recordOf(row);
  }

  #many(sql: string, ...params: Array<string | number | null>): DomainRecord[] {
    return this.#sqlite.query<Row, Array<string | number | null>>(sql).all(...params).map(recordOf);
  }

  #tx<T>(work: () => T): T {
    return this.#sqlite.transaction(work).immediate();
  }

  getById(id: string): DomainRecord | undefined {
    return this.#one("SELECT * FROM project_domains WHERE id = ?", id);
  }

  /** The project's live (not removed) row for a host name. */
  get(projectId: string, hostname: string): DomainRecord | undefined {
    return this.#one("SELECT * FROM project_domains WHERE project_id = ? AND hostname = ? AND state <> 'removed'", projectId, hostname);
  }

  /** The project's non-removed domains, oldest first. */
  list(projectId: string): DomainRecord[] {
    return this.#many("SELECT * FROM project_domains WHERE project_id = ? AND state <> 'removed' ORDER BY created_at, id", projectId);
  }

  /** Every non-removed row of a host name, whatever the project (at most one of them is verifying or active). */
  claimsFor(hostname: string): DomainRecord[] {
    return this.#many("SELECT * FROM project_domains WHERE hostname = ? AND state <> 'removed' ORDER BY created_at, id", hostname);
  }

  /** The row that holds the claim on a host name (`verifying` or `active`), if any. */
  claimant(hostname: string): DomainRecord | undefined {
    return this.#one("SELECT * FROM project_domains WHERE hostname = ? AND state IN ('verifying', 'active')", hostname);
  }

  countForProject(projectId: string): number {
    return (this.#sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM project_domains WHERE project_id = ? AND state <> 'removed'").get(projectId) as { n: number }).n;
  }

  countTotal(): number {
    return (this.#sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM project_domains WHERE state <> 'removed'").get() as { n: number }).n;
  }

  /** Every `active` row, for the routing table. */
  routable(): DomainRecord[] {
    return this.#many("SELECT * FROM project_domains WHERE state = 'active' ORDER BY hostname");
  }

  /** Rows whose next check is due: live ones, and failed or removed ones whose provider cleanup is pending. Oldest due first. */
  due(now: number, limit: number): DomainRecord[] {
    check(Number.isSafeInteger(limit) && limit >= 1, "limit must be a positive integer");
    return this.#many(
      `SELECT * FROM project_domains
        WHERE (state IN ${LIVE_STATES} OR cleanup_pending = 1) AND next_check_at IS NOT NULL AND next_check_at <= ?
        ORDER BY next_check_at, id LIMIT ?`,
      now,
      limit,
    );
  }

  /** Rows that exist at the provider and are not yet confirmed deleted: what a startup orphan report compares against. */
  providerHostnameIds(): Set<string> {
    const rows = this.#sqlite
      .query<{ id: string }, []>("SELECT provider_hostname_id AS id FROM project_domains WHERE provider_hostname_id IS NOT NULL AND (state IN ('verifying', 'active') OR cleanup_pending = 1)")
      .all();
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Records a new claim in `pending_verification`, or returns the project's existing live row for the name
   * (`created: false`; the call is idempotent). The first domain of a project is its primary unless `primary: false`.
   */
  add(input: DomainAddInput): DomainAddResult {
    check(PROJECT_ID.test(input.projectId), "projectId is not a valid identifier");
    check(Number.isSafeInteger(input.maxPerProject) && input.maxPerProject >= 1, "maxPerProject must be a positive integer");
    check(Number.isSafeInteger(input.maxTotal) && input.maxTotal >= 1, "maxTotal must be a positive integer");
    const now = this.#now();
    const nextCheckAt = input.nextCheckAt ?? now;
    return this.#tx((): DomainAddResult => {
      const project = this.#sqlite.query<{ id: string }, [string]>("SELECT id FROM projects WHERE id = ? AND deleting_at IS NULL").get(input.projectId);
      if (project === null) return { ok: false, error: { code: "project_not_found" } };
      const existing = this.get(input.projectId, input.hostname);
      if (existing !== undefined) return { ok: true, created: false, domain: existing };
      if (this.claimant(input.hostname) !== undefined) return { ok: false, error: { code: "domain_taken" } };
      if (this.countForProject(input.projectId) >= input.maxPerProject) return { ok: false, error: { code: "domain_limit", scope: "project" } };
      if (this.countTotal() >= input.maxTotal) return { ok: false, error: { code: "domain_limit", scope: "global" } };
      const hasPrimary = this.#sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM project_domains WHERE project_id = ? AND is_primary = 1 AND state <> 'removed'").get(input.projectId)?.n === 1;
      if (input.primary === true && hasPrimary) return { ok: false, error: { code: "primary_exists" } };
      const primary = !hasPrimary && input.primary !== false;
      const id = `dom_${randomUUID()}`;
      this.#sqlite
        .query(
          `INSERT INTO project_domains (id, project_id, hostname, mode, is_primary, state, txt_token, provider, created_at, next_check_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending_verification', ?, ?, ?, ?, ?)`,
        )
        .run(id, input.projectId, input.hostname, primary ? "serve" : "redirect", primary ? 1 : 0, randomBytes(16).toString("hex"), input.provider, now, nextCheckAt, now);
      return { ok: true, created: true, domain: this.getById(id) as DomainRecord };
    });
  }

  /**
   * The proof of control succeeded: `pending_verification` -> `verifying`, and every other project's pending claim on the
   * same name fails as `claimed_elsewhere` in the same transaction (the first proof wins). If another row already holds the
   * claim (it proved first), this one fails instead and the error carries it.
   */
  markVerified(id: string, options: { readonly nextCheckAt: number }): DomainVerifiedResult {
    const now = this.#now();
    return this.#tx((): DomainVerifiedResult => {
      const row = this.getById(id);
      if (row === undefined || row.state !== "pending_verification") return { ok: false, error: { code: "not_pending" } };
      if (this.claimant(row.hostname) !== undefined) {
        const failed = this.#fail(row, "claimed_elsewhere", now, null);
        return { ok: false, error: { code: "claimed_elsewhere", domain: failed } };
      }
      this.#sqlite
        .query("UPDATE project_domains SET state = 'verifying', verified_at = ?, next_check_at = ?, last_checked_at = ?, updated_at = ? WHERE id = ? AND state = 'pending_verification'")
        .run(now, options.nextCheckAt, now, now, id);
      const siblings = this.#many("SELECT * FROM project_domains WHERE hostname = ? AND id <> ? AND state = 'pending_verification'", row.hostname, id);
      const failedClaims = siblings.map((sibling) => this.#fail(sibling, "claimed_elsewhere", now, null));
      return { ok: true, domain: this.getById(id) as DomainRecord, failedClaims };
    });
  }

  /** `state` -> `failed(reason)`; a provider hostname, if any, is queued for deletion. Not for `failed` or `removed` rows. */
  #fail(row: DomainRecord, reason: DomainFailureReason, now: number, nextCheckAt: number | null): DomainRecord {
    this.#sqlite
      .query(
        `UPDATE project_domains
            SET state = 'failed', failure_reason = ?, is_primary = 0, mode = 'redirect',
                cleanup_pending = CASE WHEN provider_hostname_id IS NOT NULL THEN 1 ELSE cleanup_pending END,
                next_check_at = CASE WHEN provider_hostname_id IS NOT NULL THEN ? ELSE NULL END,
                unhealthy_since = NULL, updated_at = ?
          WHERE id = ? AND state IN ${LIVE_STATES}`,
      )
      .run(reason, nextCheckAt ?? now, now, row.id);
    return this.getById(row.id) as DomainRecord;
  }

  /** `pending_verification`, `verifying` or `active` -> `failed`. Returns the new row, or undefined when it was not live. */
  markFailed(id: string, reason: DomainFailureReason): DomainRecord | undefined {
    const now = this.#now();
    return this.#tx(() => {
      const row = this.getById(id);
      if (row === undefined || !["pending_verification", "verifying", "active"].includes(row.state)) return undefined;
      return this.#fail(row, reason, now, now);
    });
  }

  /** Any non-removed row -> `removed` (a tombstone); a provider hostname is queued for deletion. False if already removed. */
  markRemoved(id: string): boolean {
    const now = this.#now();
    return this.#tx(() => {
      const result = this.#sqlite
        .query(
          `UPDATE project_domains
              SET state = 'removed', removed_at = ?, is_primary = 0, mode = 'redirect',
                  cleanup_pending = CASE WHEN provider_hostname_id IS NOT NULL THEN 1 ELSE 0 END,
                  next_check_at = CASE WHEN provider_hostname_id IS NOT NULL THEN ? ELSE NULL END,
                  unhealthy_since = NULL, updated_at = ?
            WHERE id = ? AND state <> 'removed'`,
        )
        .run(now, now, now, id);
      return result.changes === 1;
    });
  }

  /** `verifying` -> `active`. False when the row is not `verifying` any more. */
  markActive(id: string, options: { readonly nextCheckAt: number; readonly providerStatus?: string | null; readonly sslStatus?: string | null }): boolean {
    const now = this.#now();
    const status = statusOf(options.providerStatus);
    const ssl = statusOf(options.sslStatus);
    return (
      this.#sqlite
        .query(
          `UPDATE project_domains
              SET state = 'active', activated_at = ?, next_check_at = ?, last_checked_at = ?, unhealthy_since = NULL,
                  provider_status = ?, ssl_status = ?, updated_at = ?
            WHERE id = ? AND state = 'verifying'`,
        )
        .run(now, options.nextCheckAt, now, status, ssl, now, id).changes === 1
    );
  }

  /** The provider hostname created for a row (`verifying` or `active`); false for any other state or a different id already set. */
  setProviderHostname(id: string, providerHostnameId: string): boolean {
    check(providerHostnameId.length >= 1 && providerHostnameId.length <= 128, "providerHostnameId must be 1 to 128 characters");
    const now = this.#now();
    return (
      this.#sqlite
        .query(
          `UPDATE project_domains SET provider_hostname_id = ?, updated_at = ?
            WHERE id = ? AND state IN ('verifying', 'active') AND (provider_hostname_id IS NULL OR provider_hostname_id = ?)`,
        )
        .run(providerHostnameId, now, id, providerHostnameId).changes === 1
    );
  }

  /** The provider no longer has the row's hostname: forget its id so the next step creates it again. Live `verifying` or `active` rows only. */
  clearProviderHostname(id: string): boolean {
    const now = this.#now();
    return (
      this.#sqlite
        .query("UPDATE project_domains SET provider_hostname_id = NULL, provider_status = NULL, ssl_status = NULL, updated_at = ? WHERE id = ? AND state IN ('verifying', 'active')")
        .run(now, id).changes === 1
    );
  }

  /**
   * Records the outcome of a check of a live row and schedules the next one. `unhealthySince` is `null` to clear it, a number to
   * set it, and left alone when omitted. False when the row is not live any more.
   */
  recordCheck(
    id: string,
    options: { readonly nextCheckAt: number; readonly providerStatus?: string | null; readonly sslStatus?: string | null; readonly unhealthySince?: number | null },
  ): boolean {
    const now = this.#now();
    const status = statusOf(options.providerStatus);
    const ssl = statusOf(options.sslStatus);
    const unhealthyGiven = options.unhealthySince !== undefined;
    return (
      this.#sqlite
        .query(
          `UPDATE project_domains
              SET next_check_at = ?, last_checked_at = ?,
                  provider_status = CASE WHEN ? THEN ? ELSE provider_status END,
                  ssl_status = CASE WHEN ? THEN ? ELSE ssl_status END,
                  unhealthy_since = CASE WHEN ? THEN ? ELSE unhealthy_since END,
                  updated_at = ?
            WHERE id = ? AND state IN ${LIVE_STATES}`,
        )
        .run(
          options.nextCheckAt,
          now,
          options.providerStatus === undefined ? 0 : 1,
          status,
          options.sslStatus === undefined ? 0 : 1,
          ssl,
          unhealthyGiven ? 1 : 0,
          options.unhealthySince ?? null,
          now,
          id,
        ).changes === 1
    );
  }

  /** Reschedules a live row, or a row whose cleanup is pending, without recording a check. */
  schedule(id: string, nextCheckAt: number): boolean {
    const now = this.#now();
    return (
      this.#sqlite
        .query(`UPDATE project_domains SET next_check_at = ?, updated_at = ? WHERE id = ? AND (state IN ${LIVE_STATES} OR cleanup_pending = 1)`)
        .run(nextCheckAt, now, id).changes === 1
    );
  }

  /** The provider confirmed the deletion of a failed or removed row's hostname. */
  markCleanupDone(id: string): boolean {
    const now = this.#now();
    return (
      this.#sqlite
        .query("UPDATE project_domains SET cleanup_pending = 0, next_check_at = NULL, updated_at = ? WHERE id = ? AND cleanup_pending = 1 AND state IN ('failed', 'removed')")
        .run(now, id).changes === 1
    );
  }

  /**
   * Makes `id` the project's primary (serving) domain and the current primary a redirect, atomically. Only an `active` domain
   * can be promoted: a redirect must never point at a host that does not answer yet.
   */
  setPrimary(projectId: string, id: string): DomainSetPrimaryResult {
    const now = this.#now();
    return this.#tx((): DomainSetPrimaryResult => {
      const row = this.getById(id);
      if (row === undefined || row.projectId !== projectId || row.state === "removed") return { ok: false, error: { code: "not_found" } };
      if (row.state !== "active") return { ok: false, error: { code: "not_active" } };
      if (row.isPrimary) return { ok: true, domain: row };
      this.#sqlite
        .query("UPDATE project_domains SET is_primary = 0, mode = 'redirect', updated_at = ? WHERE project_id = ? AND is_primary = 1 AND state <> 'removed'")
        .run(now, projectId);
      this.#sqlite.query("UPDATE project_domains SET is_primary = 1, mode = 'serve', updated_at = ? WHERE id = ?").run(now, id);
      return { ok: true, domain: this.getById(id) as DomainRecord };
    });
  }
}

function statusOf(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  return STATUS.test(value) ? value : "unknown";
}
