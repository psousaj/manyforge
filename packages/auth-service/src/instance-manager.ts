import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { ProjectAuthRow, ProjectAuthStore } from "@manyforge/storage";
import {
  assertSafeBetterAuthEnvironment,
  AUTH_BASE_PATH,
  AUTH_COOKIE_NAME_PREFIX,
  CLIENT_IP_HEADER,
  runtimeOptions,
  type RuntimeProvider,
} from "./auth-options";
import { providerSecretColumn } from "./columns";
import type { AuthCrypto } from "./crypto";
import type { AuthProvisioner } from "./provisioner";
import { clientBucketKey, ProcessRateLimiter, TokenBuckets } from "./rate-limit";
import { openTrustedClient } from "./trusted-connection";

/** Most Better Auth instances (and therefore pools) alive at once. */
export const MAX_INSTANCES = 24;
/** Connections per instance; also the runtime role's `CONNECTION LIMIT`. */
export const POOL_MAX = 3;
/** Connections the provisioner's admin pool may hold (`max: 4`) ... */
const ADMIN_POOL_CONNECTIONS = 4;
/** ... and the one extra connection each running provision opens as the owner role. */
const PROVISION_EXTRA_CONNECTIONS = 4;
/** Left over for an operator, monitoring and the startup check itself. */
const OPERATOR_HEADROOM = 5;
/**
 * Connections ordinary roles must be able to open at the same time: every instance's pool full
 * (24 x 3 = 72), the provisioner's admin pool and its owner-role connections (4 + 4), and operator
 * headroom (5) = 85.
 */
export const MIN_AVAILABLE_CONNECTIONS =
  MAX_INSTANCES * POOL_MAX + ADMIN_POOL_CONNECTIONS + PROVISION_EXTRA_CONNECTIONS + OPERATOR_HEADROOM;
/**
 * What per-project app databases (ADR 0014) add to a server's requirement: the database gate lets at most 16 tenant connections through at
 * once (HAProxy `maxconn` of the backend), and the app-database provisioner holds at most 2 admin connections (the lock session and the
 * project-database session). 16 + 2 = 18; auth + app databases = 85 + 18 = 103, which the platform PostgreSQL's `max_connections = 110`
 * (with 3 superuser-reserved) covers.
 */
export const APP_DATABASE_GATE_CONNECTIONS = 16;
export const APP_DATABASE_ADMIN_CONNECTIONS = 2;
export const APP_DATABASE_ADDITIONAL_CONNECTIONS = APP_DATABASE_GATE_CONNECTIONS + APP_DATABASE_ADMIN_CONNECTIONS;
export const MIN_AVAILABLE_CONNECTIONS_WITH_APP_DATABASES = MIN_AVAILABLE_CONNECTIONS + APP_DATABASE_ADDITIONAL_CONNECTIONS;

/**
 * The `max_connections` PostgreSQL needs for that: the connections above plus the ones the server
 * keeps back for superusers (`superuser_reserved_connections`) and for `pg_use_reserved_connections`
 * members (`reserved_connections`), neither of which an ordinary role can use. Both are read from
 * the server (defaults 3 and 0, so 88 with defaults).
 */
export function requiredMaxConnections(reserved: {
  readonly superuserReserved: number;
  readonly reserved: number;
}): number {
  return MIN_AVAILABLE_CONNECTIONS + reserved.superuserReserved + reserved.reserved;
}
export const IDLE_EVICT_MS = 10 * 60_000;
const DRAIN_TIMEOUT_MS = 15_000;
const HANDLER_TIMEOUT_MS = 15_000;
const SWEEP_INTERVAL_MS = 60_000;
/** Per project, across all clients. */
export const PROJECT_REQUESTS_PER_SECOND = 50;
/** Per (project, client address), so that one client cannot use up the project's allowance. */
export const CLIENT_REQUESTS_PER_SECOND = 10;

/** The signed-in user of one session, as an SSR app receives it (ADR 0014 B6). No token, no extra fields. */
export type SessionUser = {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly emailVerified: boolean;
  readonly sessionId: string;
  /** ISO-8601 expiry of the session. */
  readonly expiresAt: string;
};

/**
 * What `resolveSession` answers: the user, or a fixed state. `disabled` means auth is not enabled and ready for the
 * project; `unavailable` means the per-project budget was empty or the lookup failed (the caller must not retry in a
 * loop); `anonymous` means the request carried no valid session.
 */
export type SessionResolution = SessionUser | "anonymous" | "unavailable" | "disabled";

/** What the gateways call. Narrow on purpose: the gateway package knows nothing about Better Auth. */
export type AuthRoutes = {
  handle(projectId: string, request: Request, options?: { readonly surface: "site" | "preview" }): Promise<Response>;
  /**
   * Resolves the signed-in user of a request from its `Cookie` header, for the dynamic proxy (ADR 0014 B6). Never
   * returns a session token; the result is a fixed set of fields or a fixed state. Fresh cache hits bypass both
   * token buckets; cache misses are charged to the per-client and then the project bucket.
   */
  resolveSession(projectId: string, cookieHeader: string | null, surface: "site" | "preview"): Promise<SessionResolution>;
};

export type AuthInstanceManagerOptions = {
  readonly store: Pick<ProjectAuthStore, "get" | "listProviders">;
  readonly provisioner: Pick<AuthProvisioner, "getProjectSecret" | "getRuntimeConnectionString">;
  readonly crypto: AuthCrypto;
  /** `https://prj-<uuid>.<siteBase>` for a canonical project id, else undefined. */
  readonly siteOrigin: (projectId: string) => string | undefined;
  /** Receives redacted diagnostics only. Defaults to stderr. */
  readonly onLog?: (line: string) => void;
  readonly maxInstances?: number;
  readonly idleEvictMs?: number;
  readonly clock?: () => number;
  /** Environment the Better Auth safety check reads; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly handlerTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
  /** For tests: replaces Better Auth's `getSession` lookup (the cache, bucket and eviction logic are unchanged). */
  readonly sessionLookup?: (projectId: string, headers: Headers) => Promise<SessionLookup | null>;
  /** Process-wide bound on cached session resolutions; defaults to {@link SESSION_CACHE_MAX_ENTRIES}. */
  readonly sessionCacheMaxEntries?: number;
};

/** Better Auth's `api.getSession` output, reduced to what the gateway needs. */
type SessionLookup = {
  readonly session: { readonly id: string; readonly expiresAt: Date | string };
  readonly user: { readonly id: string; readonly email: string; readonly name: string; readonly emailVerified: boolean };
};
type Auth = {
  handler: (request: Request) => Promise<Response>;
  api: {
    getSession(options: {
      readonly headers: Headers;
      readonly query?: { readonly disableRefresh?: boolean };
    }): Promise<SessionLookup | null>;
  };
};

/** The `__Host-mf_auth.session_token` cookie, whose value is the session token. */
const SESSION_TOKEN_COOKIE_NAME = `${AUTH_COOKIE_NAME_PREFIX}session_token`;
/** Per project: at most this many cached session resolutions, keyed by `sha256(token)`. */
export const SESSION_CACHE_MAX = 4096;
/** Process-wide: at most this many cached session resolutions across all projects. */
export const SESSION_CACHE_MAX_ENTRIES = 16_384;
/** A cached resolution is trusted for this long before the token is looked up again. */
export const SESSION_CACHE_TTL_MS = 15_000;

/** The session token of a `Cookie` header, or `undefined` when there is none. */
function sessionTokenFromCookie(header: string | null): string | undefined {
  if (header === null) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === SESSION_TOKEN_COOKIE_NAME) {
      let raw = part.slice(eq + 1).trim();
      if (raw === "") return undefined;
      // Match better-call's parser: an opening quote causes the first and final byte to be
      // stripped even when the final byte is not a quote. Cookie identity must agree with the
      // auth handler or equivalent accepted spellings can occupy separate SSR cache entries.
      if (raw.codePointAt(0) === 34) raw = raw.slice(1, -1);
      try {
        return raw.includes("%") ? decodeURIComponent(raw) : raw;
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

type Entry = {
  readonly projectId: string;
  /** Row fingerprint the instance was built from; a different one means rebuild. */
  readonly version: string;
  readonly auth: Auth;
  readonly pool: Pool;
  readonly providers: readonly string[];
  inFlight: number;
  lastUsed: number;
  waiters: (() => void)[];
};

type SessionCacheEntry = {
  readonly projectId: string;
  readonly hash: string;
  readonly expiresAt: number;
  readonly value: SessionResolution;
};
type ProjectSessionCache = {
  readonly projectId: string;
  generation: number;
  inFlight: number;
  readonly entries: Map<string, SessionCacheEntry>;
};

class BusyError extends Error {
  override readonly name = "BusyError";
}
/** The project's auth was disabled or not ready by the time the instance was being built. */
class NotReadyError extends Error {
  override readonly name = "NotReadyError";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function fingerprint(row: ProjectAuthRow): string {
  return `${row.configVersion}.${row.secretVersion}.${row.keyVersion}`;
}

const SECRET_SHAPES = /postgres(?:ql)?:\/\/\S+|[A-Za-z0-9+/_=-]{32,}/g;

/** Text of anything Better Auth might pass as a "message": never throws, never returns a non-string. */
function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.name;
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

/** One printable line without connection strings or anything that looks like a secret. */
export function redactLog(text: unknown): string {
  return messageText(text)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(SECRET_SHAPES, "[redacted]")
    .slice(0, 300);
}

function empty(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

/**
 * One Better Auth instance per active project, built on demand against that project's own
 * database with its least-privilege runtime role, and kept in a bounded LRU.
 *
 * - **Freshness.** Every request reads the project's `project_auth` row (SQLite, synchronous). A
 *   row that is not enabled and `ready` answers 404 and drops the instance. A changed
 *   `config_version` (provider added, removed or changed) retires the old instance (waits until
 *   its requests finish, then ends its pool) and builds a new one. Builds are single-flight per
 *   project, and the old pool is gone before the new one connects, because the runtime role is
 *   limited to {@link POOL_MAX} connections.
 * - **Bounds.** At most `maxInstances` instances, each with {@link POOL_MAX} connections, so the
 *   PostgreSQL requirement is {@link MIN_AVAILABLE_CONNECTIONS} usable connections. An instance is only
 *   evicted (least recently used first, or after {@link IDLE_EVICT_MS} idle) while it has no
 *   request in flight; if every slot is busy a new project gets 503 `auth_busy`.
 * - **Limits.** Rate-limit counters live in a process-wide store (they survive eviction); a
 *   per-project token bucket sits in front of everything.
 * - Nothing here trusts the request for identity: the project id comes from the gateway.
 */
export class AuthInstanceManager implements AuthRoutes {
  readonly #options: AuthInstanceManagerOptions;
  readonly #entries = new Map<string, Entry>(); // insertion order = recency order
  readonly #building = new Map<string, { version: string; promise: Promise<Entry> }>();
  readonly #closing = new Map<string, Promise<void>>();
  /** Projects that have claimed a slot and are about to insert their instance. */
  readonly #reserved = new Set<string>();
  readonly #limiter: ProcessRateLimiter;
  readonly #buckets: TokenBuckets;
  readonly #clientBuckets: TokenBuckets;
  /** Per-project session-resolution cache (ADR 0014 B6), bounded per project and process-wide. */
  readonly #sessionCache = new Map<string, ProjectSessionCache>();
  /** Global recency order of cached resolutions; oldest entries are evicted first. */
  readonly #sessionOrder = new Map<SessionCacheEntry, true>();
  readonly #sessionMaxEntries: number;
  readonly #maxInstances: number;
  readonly #idleEvictMs: number;
  readonly #clock: () => number;
  readonly #log: (line: string) => void;
  #sweeper: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: AuthInstanceManagerOptions) {
    assertSafeBetterAuthEnvironment(options.env ?? process.env);
    this.#options = options;
    this.#maxInstances = options.maxInstances ?? MAX_INSTANCES;
    const sessionMaxEntries = options.sessionCacheMaxEntries ?? SESSION_CACHE_MAX_ENTRIES;
    this.#sessionMaxEntries = Number.isFinite(sessionMaxEntries)
      ? Math.max(0, Math.floor(sessionMaxEntries))
      : SESSION_CACHE_MAX_ENTRIES;
    this.#idleEvictMs = options.idleEvictMs ?? IDLE_EVICT_MS;
    this.#clock = options.clock ?? Date.now;
    this.#log = options.onLog ?? ((line) => console.error(line));
    this.#limiter = new ProcessRateLimiter({ clock: this.#clock });
    this.#buckets = new TokenBuckets({ perSecond: PROJECT_REQUESTS_PER_SECOND, clock: this.#clock });
    this.#clientBuckets = new TokenBuckets({
      perSecond: CLIENT_REQUESTS_PER_SECOND,
      maxKeys: 16_384,
      clock: this.#clock,
    });
    this.#sweeper = setInterval(() => void this.sweepIdle(), SWEEP_INTERVAL_MS);
    this.#sweeper.unref();
  }

  /** Live instances (and pools). For diagnostics and tests. */
  get size(): number {
    return this.#entries.size;
  }

  /** Cached session resolutions across all projects. For diagnostics and tests. */
  get sessionCacheSize(): number {
    return this.#sessionOrder.size;
  }

  has(projectId: string): boolean {
    return this.#entries.has(projectId);
  }

  async handle(
    projectId: string,
    request: Request,
    options?: { readonly surface: "site" | "preview" },
  ): Promise<Response> {
    if (this.#closed) return empty(503);
    const row = this.#options.store.get(projectId);
    if (row === undefined || !row.enabled || row.state !== "ready") {
      this.#drop(projectId);
      return empty(404);
    }
    // Per-client first: a client that is over its own limit must not spend the project's tokens.
    // The address header is set by the gateway (clients cannot send it); without one all such
    // requests share a bucket.
    const client = clientBucketKey(request.headers.get(CLIENT_IP_HEADER));
    if (!this.#clientBuckets.take(`${projectId}|${client}`)) return empty(429, { "Retry-After": "1" });
    if (!this.#buckets.take(projectId)) return empty(429, { "Retry-After": "1" });

    const pathname = new URL(request.url).pathname;
    if (pathname === `${AUTH_BASE_PATH}/mf/config`) {
      if (request.method !== "GET") return empty(405, { Allow: "GET" });
      return this.#config(projectId, options?.surface ?? "site");
    }

    let entry: Entry | undefined;
    try {
      for (let attempt = 0; attempt < 3 && entry === undefined; attempt++) {
        const candidate = await this.#acquire(projectId, row);
        // Still the live instance? (It could have been evicted between its build and this line.)
        if (this.#entries.get(projectId) === candidate) entry = candidate;
      }
    } catch (error) {
      if (error instanceof BusyError) {
        return json(503, { error: { code: "auth_busy" } }, { "Retry-After": "2" });
      }
      if (error instanceof NotReadyError) return empty(404);
      this.#diagnose("could not build an auth instance", error);
      return empty(503);
    }
    if (entry === undefined) return json(503, { error: { code: "auth_busy" } }, { "Retry-After": "2" });

    // A sign-out can be accepted by Better Auth under cookie spellings that are ambiguous to
    // other parsers (quotes, duplicate names and percent-encoding). Clear the project's whole
    // resolution cache rather than guessing which cached token representation it consumed.
    const isSignOut = request.method === "POST" && pathname === `${AUTH_BASE_PATH}/sign-out`;

    // From here to the increment there is no await: nothing can evict the instance in between.
    entry.inFlight++;
    let work: Promise<Response>;
    try {
      work = entry.auth.handler(request);
    } catch (error) {
      this.#settled(entry);
      this.#diagnose("auth handler failed", error);
      return empty(500);
    }
    // The slot stays accounted for until the handler really settles, even if we stop waiting.
    work.then(
      () => this.#settled(entry),
      () => this.#settled(entry),
    );
    if (isSignOut) {
      work.then(
        () => this.#clearProjectSessions(projectId),
        () => this.#clearProjectSessions(projectId),
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<Response>((resolve) => {
          timer = setTimeout(() => resolve(empty(504)), this.#options.handlerTimeoutMs ?? HANDLER_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.#diagnose("auth handler failed", error);
      return empty(500);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Resolves the signed-in user of a request for the dynamic proxy (ADR 0014 B6). The cookie header is the request's
   * `Cookie`, never a response: the session token is hashed and used only as a cache key, and the answer holds fixed
   * fields or a fixed state, never a token.
   *
   * - Auth not enabled and ready for the project: `disabled` (and its cached resolutions are dropped).
   * - No session cookie: `anonymous` (nothing is charged to either bucket).
   * - A fresh cached resolution: returned as-is without consuming either the per-client or project bucket.
   * - A cache miss charges the per-client bucket first, then the project bucket; an empty bucket answers `unavailable`
   *   (fail closed). Lookups stay read-only: `getSession` gets `disableRefresh: true`, so an SSR render never extends
   *   a session's expiry (the browser `/api/auth/get-session` route still refreshes as usual).
   * - Otherwise Better Auth's `getSession` resolves the token; a null or expired answer is `anonymous`. Results are
   *   cached for at most {@link SESSION_CACHE_TTL_MS} and never past the session's own expiry. Sign-out, disabling
   *   or retiring a project drops all its entries; lookups invalidated while in flight are not stored.
   */
  async resolveSession(projectId: string, cookieHeader: string | null, surface: "site" | "preview", clientIp?: string): Promise<SessionResolution> {
    void surface;
    if (this.#closed) return "unavailable";
    const row = this.#options.store.get(projectId);
    if (row === undefined || !row.enabled || row.state !== "ready") {
      this.#clearProjectSessions(projectId);
      return "disabled";
    }
    const token = sessionTokenFromCookie(cookieHeader);
    if (token === undefined) return "anonymous";
    const hash = createHash("sha256").update(token).digest("hex");
    const cached = this.#sessionCacheLookup(projectId, hash, this.#clock());
    if (cached !== undefined) return cached;

    // Cache misses stay interactive: charge the gateway-derived client before the project bucket.
    const client = clientBucketKey(clientIp ?? null);
    if (!this.#clientBuckets.take(`${projectId}|${client}`)) return "unavailable";
    if (!this.#buckets.take(projectId)) return "unavailable";

    let state = this.#sessionCache.get(projectId);
    if (state === undefined) {
      state = { projectId, generation: 0, inFlight: 0, entries: new Map() };
      this.#sessionCache.set(projectId, state);
    }
    state.inFlight++;
    const generation = state.generation;
    let resolution: SessionResolution;
    let leased: Entry | undefined;
    try {
      try {
        const lookup = this.#options.sessionLookup;
        if (lookup === undefined) {
          for (let attempt = 0; attempt < 3 && leased === undefined; attempt++) {
            const candidate = await this.#acquire(projectId, row);
            // Match handle(): an instance may be evicted while #acquire awaits its build.
            if (this.#entries.get(projectId) === candidate) leased = candidate;
          }
          if (leased === undefined) throw new BusyError("auth instance changed while acquiring a session lease");
          // No await between checking currentness and taking the lease.
          leased.inFlight++;
        }
        const headers = new Headers({ cookie: cookieHeader ?? "" });
        const result = lookup !== undefined
          ? await lookup(projectId, headers)
          : await (leased as Entry).auth.api.getSession({ headers, query: { disableRefresh: true } });
        if (result === null) resolution = "anonymous";
        else if (new Date(result.session.expiresAt).getTime() <= this.#clock()) resolution = "anonymous";
        else {
          resolution = {
            userId: result.user.id,
            email: result.user.email,
            name: result.user.name,
            emailVerified: result.user.emailVerified,
            sessionId: result.session.id,
            expiresAt: new Date(result.session.expiresAt).toISOString(),
          };
        }
      } catch {
        resolution = "unavailable";
      } finally {
        if (leased !== undefined) this.#settled(leased);
      }
      if (this.#sessionCache.get(projectId) === state && state.generation === generation) {
        this.#storeSessionEntry(state, hash, resolution, this.#clock());
      }
    } finally {
      state.inFlight--;
      this.#maybeDropSessionState(state);
    }
    return resolution;
  }

  /** A fresh cached resolution, bumping both recency orders; an expired entry is released and treated as a miss. */
  #sessionCacheLookup(projectId: string, hash: string, now: number): SessionResolution | undefined {
    const state = this.#sessionCache.get(projectId);
    const entry = state?.entries.get(hash);
    if (state === undefined || entry === undefined) return undefined;
    if (now >= entry.expiresAt) {
      this.#removeSessionEntry(state, entry);
      return undefined;
    }
    state.entries.delete(hash);
    state.entries.set(hash, entry);
    this.#sessionOrder.delete(entry);
    this.#sessionOrder.set(entry, true);
    return entry.value;
  }

  #storeSessionEntry(state: ProjectSessionCache, hash: string, value: SessionResolution, at: number): void {
    if (this.#sessionMaxEntries <= 0) return;
    const existing = state.entries.get(hash);
    if (existing !== undefined) this.#removeSessionEntry(state, existing);
    while (state.entries.size >= SESSION_CACHE_MAX) {
      const oldest = state.entries.values().next().value;
      if (oldest === undefined) break;
      this.#removeSessionEntry(state, oldest);
    }
    while (this.#sessionOrder.size >= this.#sessionMaxEntries) {
      const oldest = this.#sessionOrder.keys().next().value;
      if (oldest === undefined) break;
      const oldestState = this.#sessionCache.get(oldest.projectId);
      if (oldestState !== undefined) this.#removeSessionEntry(oldestState, oldest);
      else this.#sessionOrder.delete(oldest);
    }
    let expiresAt = at + SESSION_CACHE_TTL_MS;
    if (typeof value === "object") {
      const sessionExpiresAt = Date.parse(value.expiresAt);
      if (Number.isFinite(sessionExpiresAt)) expiresAt = Math.min(expiresAt, sessionExpiresAt);
    }
    const entry: SessionCacheEntry = { projectId: state.projectId, hash, expiresAt, value };
    state.entries.set(hash, entry);
    this.#sessionOrder.set(entry, true);
  }

  #removeSessionEntry(state: ProjectSessionCache, entry: SessionCacheEntry): void {
    if (state.entries.get(entry.hash) === entry) state.entries.delete(entry.hash);
    this.#sessionOrder.delete(entry);
    this.#maybeDropSessionState(state);
  }

  #maybeDropSessionState(state: ProjectSessionCache): void {
    if (state.entries.size === 0 && state.inFlight === 0 && this.#sessionCache.get(state.projectId) === state) {
      this.#sessionCache.delete(state.projectId);
    }
  }

  /** Invalidates lookups in flight for the project and drops one token's entry or all of its entries. */
  #invalidateSessions(projectId: string, hash?: string): void {
    const state = this.#sessionCache.get(projectId);
    if (state === undefined) return;
    state.generation++;
    if (hash !== undefined) {
      const entry = state.entries.get(hash);
      if (entry !== undefined) this.#removeSessionEntry(state, entry);
    } else {
      for (const entry of [...state.entries.values()]) this.#removeSessionEntry(state, entry);
    }
    this.#maybeDropSessionState(state);
  }

  #clearProjectSessions(projectId: string): void {
    this.#invalidateSessions(projectId);
  }

  #pruneExpiredSessions(now: number): void {
    for (const entry of [...this.#sessionOrder.keys()]) {
      if (entry.expiresAt > now) continue;
      const state = this.#sessionCache.get(entry.projectId);
      if (state !== undefined) this.#removeSessionEntry(state, entry);
      else this.#sessionOrder.delete(entry);
    }
  }

  #clearAllSessions(): void {
    for (const projectId of [...this.#sessionCache.keys()]) this.#invalidateSessions(projectId);
    this.#sessionOrder.clear();
  }

  /**
   * Retires the project's instance now (waiting, bounded, for its requests to finish, then ending
   * its pool). Used after the management API disables auth so the pool does not linger until the
   * idle sweep. A no-op when there is no instance; the next request rebuilds one if auth is on.
   */
  async retire(projectId: string): Promise<void> {
    this.#clearProjectSessions(projectId);
    const entry = this.#entries.get(projectId);
    if (entry !== undefined) await this.#retireIfCurrent(entry);
    else await this.#closing.get(projectId);
  }

  /** Retires every instance idle for longer than the idle limit. Runs on a timer; callable for tests. */
  async sweepIdle(): Promise<number> {
    this.#pruneExpiredSessions(this.#clock());
    const cutoff = this.#clock() - this.#idleEvictMs;
    const stale = [...this.#entries.values()].filter((entry) => entry.inFlight === 0 && entry.lastUsed <= cutoff);
    await Promise.all(stale.map((entry) => this.#retireIfCurrent(entry)));
    return stale.length;
  }

  /** Ends every pool. In-flight requests get {@link DRAIN_TIMEOUT_MS} to finish. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#clearAllSessions();
    if (this.#sweeper !== undefined) clearInterval(this.#sweeper);
    this.#sweeper = undefined;
    await Promise.allSettled([...this.#building.values()].map((pending) => pending.promise));
    await Promise.all([...this.#entries.values()].map((entry) => this.#retireIfCurrent(entry)));
    await Promise.all(this.#closing.values());
  }

  #config(projectId: string, surface: "site" | "preview"): Response {
    // Providers are only advertised where OAuth works: the site host (the callback URL is the site's).
    const providers =
      surface === "site"
        ? this.#options.store
            .listProviders(projectId)
            .filter((provider) => provider.enabled)
            .map((provider) => provider.provider)
        : [];
    return json(200, { enabled: true, emailPassword: true, providers });
  }

  #diagnose(message: string, error: unknown): void {
    const code = (error as { code?: unknown } | null)?.code;
    const name = error instanceof Error ? error.name : typeof error;
    this.#log(`manyforge-auth: ${message} (${name}${typeof code === "string" ? ` ${code}` : ""})`);
  }

  #settled(entry: Entry): void {
    entry.inFlight--;
    entry.lastUsed = this.#clock();
    if (entry.inFlight === 0) {
      const waiters = entry.waiters;
      entry.waiters = [];
      for (const wake of waiters) wake();
    }
  }

  /** Drops an instance whose project is no longer enabled and ready, and its cached sessions. */
  #drop(projectId: string): void {
    this.#clearProjectSessions(projectId);
    const entry = this.#entries.get(projectId);
    if (entry !== undefined) void this.#retireIfCurrent(entry);
  }

  #retireIfCurrent(entry: Entry): Promise<void> {
    if (this.#entries.get(entry.projectId) !== entry) return this.#closing.get(entry.projectId) ?? Promise.resolve();
    this.#entries.delete(entry.projectId);
    this.#clearProjectSessions(entry.projectId);
    return this.#retire(entry);
  }

  /** Waits for the instance's requests to finish (bounded), then ends its pool. */
  #retire(entry: Entry): Promise<void> {
    const previous = this.#closing.get(entry.projectId) ?? Promise.resolve();
    const done: Promise<void> = (async () => {
      await previous;
      if (entry.inFlight > 0) {
        await Promise.race([
          new Promise<void>((resolve) => entry.waiters.push(resolve)),
          sleep(this.#options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS),
        ]);
      }
      await entry.pool.end().catch(() => {});
    })().finally(() => {
      if (this.#closing.get(entry.projectId) === done) this.#closing.delete(entry.projectId);
    });
    this.#closing.set(entry.projectId, done);
    return done;
  }

  async #acquire(projectId: string, row: ProjectAuthRow): Promise<Entry> {
    const version = fingerprint(row);
    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = this.#entries.get(projectId);
      if (entry !== undefined && entry.version === version) {
        this.#entries.delete(projectId); // bump recency
        this.#entries.set(projectId, entry);
        entry.lastUsed = this.#clock();
        return entry;
      }
      const pending = this.#building.get(projectId);
      if (pending !== undefined) {
        if (pending.version === version) return pending.promise;
        await pending.promise.catch(() => {}); // a build for another version: let it finish, then look again
        continue;
      }
      const promise = this.#build(projectId);
      const slot = { version, promise };
      this.#building.set(projectId, slot);
      const clear = () => {
        if (this.#building.get(projectId) === slot) this.#building.delete(projectId);
      };
      promise.then(clear, clear);
      return promise;
    }
    throw new BusyError("auth configuration is changing");
  }

  async #build(projectId: string): Promise<Entry> {
    // The previous instance of this project (a changed configuration) goes first: its pool and the
    // new one would otherwise share the role's three connections.
    const old = this.#entries.get(projectId);
    if (old !== undefined) await this.#retireIfCurrent(old);
    await this.#closing.get(projectId);
    if (this.#closed) throw new BusyError("closed");

    await this.#makeRoom(projectId); // reserves the slot
    try {
      return this.#construct(projectId);
    } finally {
      this.#reserved.delete(projectId);
    }
  }

  #construct(projectId: string): Entry {
    // Re-read now that awaits are over, so the instance matches the row at construction time.
    const row = this.#options.store.get(projectId);
    if (row === undefined || !row.enabled || row.state !== "ready") throw new NotReadyError("auth is not available");
    const secret = this.#options.provisioner.getProjectSecret(projectId);
    const connectionString = this.#options.provisioner.getRuntimeConnectionString(projectId);
    const siteOrigin = this.#options.siteOrigin(projectId);
    if (secret === undefined || connectionString === undefined || siteOrigin === undefined) {
      throw new NotReadyError("auth is not available");
    }

    const providers: RuntimeProvider[] = [];
    for (const provider of this.#options.store.listProviders(projectId)) {
      if (!provider.enabled) continue;
      providers.push({
        provider: provider.provider,
        clientId: provider.clientId,
        clientSecret: this.#options.crypto.open(provider.clientSecretEnc, {
          projectId,
          column: providerSecretColumn(provider.provider),
          keyVersion: provider.keyVersion,
        }),
      });
    }

    const pool = new Pool({
      connectionString,
      max: POOL_MAX,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
      application_name: "manyforge-auth-runtime",
    });
    // An idle connection dropped by the server must not crash the process.
    pool.on("error", () => {});
    const log = (level: string, message: unknown, ...args: unknown[]): void => {
      const detail = args
        .map((arg) => {
          if (!(arg instanceof Error)) return typeof arg;
          const code = (arg as { code?: unknown }).code;
          return typeof code === "string" ? `${arg.name} ${code}` : arg.name;
        })
        .join(",");
      this.#log(`manyforge-auth[${projectId}] ${level}: ${redactLog(message)}${detail === "" ? "" : ` (${detail})`}`);
    };
    let auth: Auth;
    try {
      auth = betterAuth(
        runtimeOptions({
          dialect: new PostgresDialect({ pool }),
          siteOrigin,
          secret: { version: row.secretVersion, value: secret },
          providers,
          rateLimitStorage: this.#limiter.storageFor(projectId),
          log,
        }),
      ) as unknown as Auth;
    } catch (error) {
      void pool.end().catch(() => {});
      throw error;
    }

    const entry: Entry = {
      projectId,
      version: fingerprint(row),
      auth,
      pool,
      providers: providers.map((provider) => provider.provider),
      inFlight: 0,
      lastUsed: this.#clock(),
      waiters: [],
    };
    this.#entries.set(projectId, entry);
    return entry;
  }

  /** Frees a slot by evicting the least recently used idle instance, or throws {@link BusyError}. */
  async #makeRoom(projectId: string): Promise<void> {
    for (;;) {
      // Pools still being closed hold connections too, so they count.
      const used =
        this.#entries.size + this.#reserved.size + [...this.#closing.keys()].filter((id) => id !== projectId).length;
      if (used < this.#maxInstances) {
        this.#reserved.add(projectId);
        return;
      }
      let victim: Entry | undefined;
      for (const entry of this.#entries.values()) {
        if (entry.inFlight === 0) {
          victim = entry; // first = least recently used
          break;
        }
      }
      if (victim === undefined) {
        const closing = [...this.#closing.entries()].find(([id]) => id !== projectId);
        if (closing === undefined) throw new BusyError("all authentication slots are busy");
        await closing[1]; // a slot is about to free up
        continue;
      }
      await this.#retireIfCurrent(victim);
    }
  }
}

export type ConnectionCapacity = {
  readonly maxConnections: number;
  readonly superuserReserved: number;
  readonly reserved: number;
  /** Connections an ordinary role can hold at once: `max_connections` minus the two reservations. */
  readonly available: number;
};

export class AuthCapacityError extends Error {
  override readonly name = "AuthCapacityError";
  constructor(
    readonly capacity: ConnectionCapacity,
    readonly requiredAvailable: number,
  ) {
    super(
      `PostgreSQL allows ${capacity.available} ordinary connections (max_connections ${capacity.maxConnections} minus ` +
        `superuser_reserved_connections ${capacity.superuserReserved} and reserved_connections ${capacity.reserved}); ` +
        `ManyForge Auth needs at least ${requiredAvailable}`,
    );
  }
}

/**
 * Every instance can hold {@link POOL_MAX} connections, so the platform PostgreSQL must leave
 * {@link MIN_AVAILABLE_CONNECTIONS} for ordinary roles after its own reservations. Reads
 * `max_connections`, `superuser_reserved_connections` and `reserved_connections` from the server and
 * throws {@link AuthCapacityError} when too few remain; any other error (server unreachable, ...)
 * is the caller's to treat as it sees fit.
 */
export async function verifyConnectionCapacity(
  databaseUrl: string,
  requiredAvailable = MIN_AVAILABLE_CONNECTIONS,
): Promise<ConnectionCapacity> {
  const client = await openTrustedClient(databaseUrl, { config: { connectionTimeoutMillis: 5_000, statement_timeout: 5_000 } });
  try {
    const { rows } = await client.query<{ max: string; superuser_reserved: string; reserved: string }>(
      `SELECT pg_catalog.current_setting('max_connections') AS max,
              pg_catalog.current_setting('superuser_reserved_connections') AS superuser_reserved,
              coalesce(pg_catalog.current_setting('reserved_connections', true), '0') AS reserved`,
    );
    const row = rows[0];
    const maxConnections = Number(row?.max);
    const superuserReserved = Number(row?.superuser_reserved);
    const reserved = Number(row?.reserved);
    if (![maxConnections, superuserReserved, reserved].every((n) => Number.isInteger(n) && n >= 0)) {
      throw new Error("could not read the PostgreSQL connection settings");
    }
    const capacity: ConnectionCapacity = {
      maxConnections,
      superuserReserved,
      reserved,
      available: maxConnections - superuserReserved - reserved,
    };
    if (capacity.available < requiredAvailable) throw new AuthCapacityError(capacity, requiredAvailable);
    return capacity;
  } finally {
    await client.end().catch(() => {});
  }
}
