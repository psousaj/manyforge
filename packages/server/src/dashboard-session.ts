/**
 * The operator dashboard session (`/dashboard/api/session` on the management host) and the cookie it hands the dashboard.
 *
 * Trust model, read before changing anything:
 * - There is one human, the operator. The session is proved with the same operator password as the OAuth consent page, through the same
 *   `OperatorLogin` (one verification at a time, the same address-bucket lockout and global ceiling, the same audit log, the same
 *   `unlock`). This file has no password logic of its own, so it cannot be a weaker way in.
 * - The cookie `__Host-mf_dash` carries 256 random bits (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`). Only its SHA-256
 *   is stored (`DashboardSessionStore`, SQLite), so sessions survive a restart and a database read is not a credential. A session ends at
 *   its absolute expiry (12 hours), at logout, or when a newer login needs room (at most 10 live).
 * - The cookie is a credential for the management REST API only through `authenticate`, which `createManagementApp` consults when a
 *   request carries no `Authorization` header: it then acts exactly as the operator's admin token does, through the same authorization
 *   code (no route knows about cookies, and there is no privileged bypass). It is accepted only for a same-origin request from the
 *   dashboard: `Origin` is `https://<management host>` (or, for the browsers that send no `Origin` on a same-origin GET, `Sec-Fetch-Site`
 *   is `same-origin`) AND the custom header `X-ManyForge-Dashboard: 1` is present, for every method including GET. Anything else, a
 *   cross-site form or fetch included, makes the cookie be ignored (401): `SameSite=Strict` is the first wall, this is the second.
 * - A bearer token never touches any of this, and the `/mcp` endpoint never reads the cookie.
 * - Responses carry fixed strings and `no-store`. Nothing from a request is echoed.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { PeerInfo } from "@manyforge/gateway";
import type { DashboardSessionStore, OAuthStore } from "@manyforge/storage";
import { ApiError, errorResponse, json } from "./errors";
import { limitKey, type LoginAttempt, type OperatorLogin } from "./operator-login";
import { OPERATOR_PASSWORD_MAX_LENGTH } from "./operator-password";
import { WindowLimiter } from "./oauth/limits";
import { BoundedBodyReader, deadline, UploadTimeoutError } from "./upload";

export const DASHBOARD_COOKIE = "__Host-mf_dash";
/** The header the dashboard puts on every request that relies on the cookie. */
export const DASHBOARD_HEADER = "x-manyforge-dashboard";
export const DASHBOARD_SESSION_PATH = "/dashboard/api/session";
const BODY_LIMIT = 4 * 1024;
const BODY_TIMEOUT_MS = 10_000;
const MINUTE_MS = 60_000;

export type DashboardSessionsDeps = {
  /** `https://<management host>`: the one `Origin` that may use the cookie. Never taken from a request. */
  readonly origin: string;
  readonly sessions: DashboardSessionStore;
  readonly login: OperatorLogin;
  readonly audit: Pick<OAuthStore, "audit">;
  readonly now: () => number;
  /** Receives unexpected errors reduced to a name. Never given request data. */
  readonly onInternalError: (error: unknown) => void;
  /** Login attempts per client address per 15 minutes (default 20) and from everywhere (default 100). */
  readonly attemptsPerIpPer15Min?: number;
  readonly attemptsGlobalPer15Min?: number;
};

export type DashboardSessions = {
  /** `undefined` when the path is not the session path (the caller routes it elsewhere). */
  readonly handle: (request: Request, peer?: PeerInfo) => Promise<Response | undefined>;
  /**
   * Whether this request carries a live dashboard session AND passes the same-origin checks, so the management API may treat it as the
   * operator. False for everything else (no cookie, an unknown or expired one, a cross-site request, no dashboard header).
   */
  readonly authenticate: (request: Request) => boolean;
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();
const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

function sanitizeError(error: unknown): Error {
  const name = error instanceof Error ? error.name : "Error";
  return new Error(`dashboard session handler failed (${name})`);
}

export function createDashboardSessions(deps: DashboardSessionsDeps): DashboardSessions {
  const { sessions, login, now } = deps;
  const perIp = new WindowLimiter({ limit: deps.attemptsPerIpPer15Min ?? 20, windowMs: 15 * MINUTE_MS, now });
  const global = new WindowLimiter({ limit: deps.attemptsGlobalPer15Min ?? 100, windowMs: 15 * MINUTE_MS, now });

  /** The session cookie value; `undefined` when absent or when two cookies of that name arrive (refuse to guess). */
  function readCookie(request: Request): string | undefined {
    const header = request.headers.get("cookie");
    if (header === null) return undefined;
    let found: string | undefined;
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index < 0 || part.slice(0, index).trim() !== DASHBOARD_COOKIE) continue;
      if (found !== undefined) return undefined;
      found = part.slice(index + 1).trim();
    }
    return found;
  }

  /**
   * The same-origin proof: `Origin` is exactly the management origin, or no usable `Origin` came on a GET or HEAD and the browser says
   * `same-origin`; a `Sec-Fetch-Site` that says anything else refuses outright; and the dashboard header is `1`.
   */
  function sameOriginDashboard(request: Request): boolean {
    if (request.headers.get(DASHBOARD_HEADER) !== "1") return false;
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite !== null && fetchSite !== "same-origin") return false;
    const origin = request.headers.get("origin");
    // `Origin` is compared byte for byte with `https://<host>`: browsers omit the default port and send the host in lower case, so a
    // port, a trailing slash or other case is not this origin. The dashboard therefore needs the management host on the default port.
    if (origin !== null && origin !== "null") return safeEqual(origin, deps.origin);
    // No usable Origin: browsers send none on a same-origin GET or HEAD, and always send one on a POST, PATCH, PUT or DELETE, so
    // `Sec-Fetch-Site` alone may vouch for a safe method only.
    return fetchSite === "same-origin" && (request.method === "GET" || request.method === "HEAD");
  }

  /** The live session of the request's cookie, regardless of the origin checks. */
  function liveSession(request: Request): { readonly secret: string; readonly expiresAt: number } | undefined {
    const secret = readCookie(request);
    if (secret === undefined) return undefined;
    const session = sessions.authenticate(secret);
    return session === undefined ? undefined : { secret, expiresAt: session.expiresAt };
  }

  const setCookie = (secret: string, expiresAt: number) =>
    `${DASHBOARD_COOKIE}=${secret}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.max(1, Math.floor((expiresAt - now()) / 1000))}`;
  const clearCookie = `${DASHBOARD_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

  const view = (expiresAt: number) => ({ operator: true, expiresAt: new Date(expiresAt).toISOString() });
  const unauthorized = () => errorResponse(new ApiError(401, "unauthorized", "no valid dashboard session"));
  const forbidden = () => errorResponse(new ApiError(403, "forbidden", "this request must come from the dashboard of this server"));
  const invalidRequest = (message: string) => errorResponse(new ApiError(400, "invalid_request", message));

  async function readPassword(request: Request): Promise<string | Response> {
    const type = (request.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase();
    if (type !== "application/json") return errorResponse(new ApiError(415, "unsupported_media_type", "Content-Type must be application/json"));
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      if (!/^[0-9]{1,16}$/.test(declared)) return invalidRequest("Content-Length is invalid");
      if (Number(declared) > BODY_LIMIT) return errorResponse(new ApiError(413, "payload_too_large", "request body is too large"));
    }
    if (request.body === null) return invalidRequest('a JSON body {"password": "..."} is required');
    const limit = deadline(BODY_TIMEOUT_MS);
    const reader = new BoundedBodyReader(request.body, limit.signal);
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const chunk = await reader.next(BODY_LIMIT + 1 - total);
        if (!chunk) break;
        total += chunk.byteLength;
        if (total > BODY_LIMIT) return errorResponse(new ApiError(413, "payload_too_large", "request body is too large"));
        parts.push(chunk);
      }
    } catch (error) {
      if (error instanceof UploadTimeoutError) return errorResponse(new ApiError(408, "request_timeout", "request body timed out"));
      return invalidRequest("the request body is malformed");
    } finally {
      limit.clear();
      await reader.cancel();
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
    } catch {
      return errorResponse(new ApiError(400, "invalid_json", "request body is not valid JSON"));
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return invalidRequest("request body must be a JSON object");
    const object = value as Record<string, unknown>;
    if (Object.keys(object).some((key) => key !== "password")) return invalidRequest("request body has an unknown field");
    const password = object.password;
    if (typeof password !== "string" || password === "" || password.length > OPERATOR_PASSWORD_MAX_LENGTH) {
      return invalidRequest("password must be the operator password");
    }
    return password;
  }

  const locked = (seconds: number) =>
    errorResponse(new ApiError(429, "login_locked", "too many wrong passwords were entered; try again later", { headers: { "Retry-After": String(seconds) } }));

  async function create(request: Request, peer: PeerInfo | undefined): Promise<Response> {
    // The proof comes first: a request without it is refused before it can spend any budget, so a client that is not the dashboard (a
    // cross-site page, or anything that does not send the header and Origin) cannot use up the per-address or the global allowance.
    if (!sameOriginDashboard(request)) return forbidden();
    const ip = login.clientIp(request, peer);
    const wait = perIp.hit(limitKey(ip)) ?? global.hit("*");
    if (wait !== undefined) {
      return errorResponse(new ApiError(429, "rate_limited", "too many login attempts; retry later", { headers: { "Retry-After": String(wait) } }));
    }
    login.syncUnlock();
    const bucket = login.bucketOf(ip);
    const lockedFor = login.lockedForSeconds(bucket);
    if (lockedFor > 0) return locked(lockedFor);
    const password = await readPassword(request);
    if (typeof password !== "string") return password;

    const queued = login.attempt(password, { bucket, ip });
    if (queued === undefined) return errorResponse(new ApiError(503, "busy", "the server is busy; try again in a moment", { headers: { "Retry-After": "5" } }));
    let outcome: LoginAttempt;
    try {
      outcome = await queued;
    } catch (error) {
      deps.onInternalError(sanitizeError(error));
      return errorResponse(new ApiError(500, "internal_error", "internal error"));
    }
    // The lock is decided inside the queued attempt (see `OperatorLogin.attempt`): a correct password that waited behind the failure that
    // locked the bucket comes back `locked`, never `granted`.
    if (outcome.kind === "locked") return locked(outcome.seconds);
    if (outcome.kind === "wrong") {
      if (outcome.lock !== undefined) return locked(Math.ceil(outcome.lock.lockMs / 1000));
      return errorResponse(new ApiError(401, "invalid_credentials", "the password is not correct"));
    }
    // A new session replaces the one this browser presented, if any.
    const previous = readCookie(request);
    if (previous !== undefined) sessions.revoke(previous);
    const created = sessions.create();
    deps.audit.audit({ event: "dashboard_login", ...login.auditContext(ip) });
    return json(200, view(created.expiresAt), { "Set-Cookie": setCookie(created.secret, created.expiresAt) });
  }

  function read(request: Request): Response {
    // Without the same-origin proof the cookie is not looked at: the answer is the one an anonymous caller gets.
    if (!sameOriginDashboard(request)) return unauthorized();
    const session = liveSession(request);
    return session === undefined ? unauthorized() : json(200, view(session.expiresAt));
  }

  function end(request: Request, peer: PeerInfo | undefined): Response {
    if (!sameOriginDashboard(request)) return forbidden();
    const secret = readCookie(request);
    // Idempotent: logging out without a live session is the same 204, and the browser's cookie is cleared either way.
    if (secret !== undefined && sessions.revoke(secret)) deps.audit.audit({ event: "dashboard_logout", ...login.auditContext(login.clientIp(request, peer)) });
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Set-Cookie": clearCookie } });
  }

  return {
    authenticate: (request) => sameOriginDashboard(request) && liveSession(request) !== undefined,
    handle: async (request, peer) => {
      if (new URL(request.url).pathname !== DASHBOARD_SESSION_PATH) return undefined;
      try {
        switch (request.method) {
          case "POST":
            return await create(request, peer);
          case "GET":
            return read(request);
          case "DELETE":
            return end(request, peer);
          default:
            return new Response(null, { status: 405, headers: { Allow: "GET, POST, DELETE", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
        }
      } catch (error) {
        deps.onInternalError(sanitizeError(error));
        return errorResponse(new ApiError(500, "internal_error", "internal error"));
      }
    },
  };
}
