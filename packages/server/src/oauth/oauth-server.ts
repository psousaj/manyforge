/**
 * ManyForge as an OAuth 2.1 authorization server for the remote MCP endpoint.
 *
 * Trust model, read before changing anything:
 * - `issuer` and `resource` come from configuration. No request header (`Host`, `X-Forwarded-*`) is
 *   ever used to build a URL, a redirect or a token audience.
 * - There is one human, the operator, who proves who they are with a password on the consent page.
 *   The password is verified against an argon2id hash, one verification at a time, and failures lock
 *   the login per address bucket, with a global ceiling and an operator unlock (see `LoginThrottles`).
 *   Nothing here stores or logs the password.
 * - A pending authorization request lives in server memory behind an unguessable id carried by a
 *   `__Host-` cookie and echoed in the form (double submit), plus an `Origin` / `Sec-Fetch-Site` check.
 *   At most three password attempts are allowed per pending request.
 * - Errors found before the client and `redirect_uri` are validated are shown on an error page and
 *   never redirect (an unvalidated redirect would be an open redirector). Later errors redirect with
 *   `error`, `state` and `iss` only.
 * - Authorization codes are 256-bit, in memory, valid 60 s and single use; presenting one a second time
 *   revokes the grant it produced. PKCE `S256` is mandatory and the grant is bound to `resource`.
 * - Responses carry fixed strings. Unexpected errors are reported to `onInternalError` reduced to a
 *   name, so a password, token or code can never reach a log through an exception message.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { selectClientIp, type PeerInfo } from "@manyforge/gateway";
import type { DeploymentStore, OAuthClient, OAuthStore } from "@manyforge/storage";
import { json } from "../errors";
import { OPERATOR_PASSWORD_MAX_LENGTH } from "../operator-password";
import { BoundedBodyReader, deadline, UploadTimeoutError } from "../upload";
import { consentPage, errorPage, pageHeaders, STYLESHEET, STYLESHEET_PATH } from "./html";
import { LoginThrottles, SingleFlight, WindowLimiter } from "./limits";
import { checkRedirectUri, withParams } from "./redirect";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Every request body on these endpoints is small; larger ones are refused. */
export const OAUTH_BODY_LIMIT = 8 * 1024;
const BODY_TIMEOUT_MS = 10_000;
const COOKIE_NAME = "__Host-mf_consent";
const PENDING_TTL_MS = 10 * MINUTE_MS;
const MAX_PENDING = 200;
const MAX_PASSWORD_ATTEMPTS = 3;
const CODE_TTL_MS = 60_000;
/** Used codes are remembered this long past expiry so a replay is still recognised. */
const CODE_RETENTION_MS = 10 * MINUTE_MS;
const MAX_CODES = 1000;
const UNAPPROVED_MAX_AGE_MS = 24 * HOUR_MS;
const MAINTENANCE_INTERVAL_MS = MINUTE_MS;
const MAX_STATE_LENGTH = 512;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CODE_CHALLENGE = /^[A-Za-z0-9_.~-]{43,128}$/;
const CODE_VERIFIER = /^[A-Za-z0-9_.~-]{43,128}$/;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

export type OAuthLimits = {
  /** Registrations per client address per hour. */
  readonly registerPerIpPerHour: number;
  /** Registrations from everywhere per hour. */
  readonly registerGlobalPerHour: number;
  /** Registered clients that never completed consent; registration is refused beyond this. */
  readonly maxUnapprovedClients: number;
  /** Approved, unrevoked clients; registration is refused beyond this. */
  readonly maxApprovedClients: number;
  readonly authorizeGetPerIpPer15Min: number;
  readonly authorizePostPerIpPer15Min: number;
  /** Authorize GETs and POSTs from everywhere together, per 15 minutes. */
  readonly authorizeGetGlobalPer15Min: number;
  readonly authorizePostGlobalPer15Min: number;
  /** Failed password attempts from all address buckets together that lock every login for a while. */
  readonly globalFailuresPerHour: number;
  /** Pending authorization requests kept per client and per client address; the oldest of that group is dropped beyond it. */
  readonly maxPendingPerClient: number;
  readonly maxPendingPerIp: number;
  readonly tokenPerIpPerMinute: number;
  readonly revokePerIpPerMinute: number;
};

export const DEFAULT_OAUTH_LIMITS: OAuthLimits = {
  registerPerIpPerHour: 10,
  registerGlobalPerHour: 100,
  maxUnapprovedClients: 50,
  maxApprovedClients: 25,
  authorizeGetPerIpPer15Min: 60,
  authorizePostPerIpPer15Min: 20,
  authorizeGetGlobalPer15Min: 300,
  authorizePostGlobalPer15Min: 100,
  globalFailuresPerHour: 50,
  maxPendingPerClient: 10,
  maxPendingPerIp: 20,
  tokenPerIpPerMinute: 120,
  revokePerIpPerMinute: 60,
};

export type OAuthServerDeps = {
  /** `https://<management host>`; the `iss` of every response. */
  readonly issuer: string;
  /** `<issuer>/mcp`; the only audience a grant can be bound to. */
  readonly resource: string;
  readonly store: OAuthStore;
  /** Only consulted after the operator password is verified: the consent page never lists projects. */
  readonly projects: Pick<DeploymentStore, "projectExists">;
  readonly operatorPasswordHash: string;
  /** Canonical IP literals of trusted reverse proxies. */
  readonly trustedProxies: ReadonlySet<string>;
  readonly now: () => number;
  /** Receives unexpected errors reduced to a name. Never given request data. */
  readonly onInternalError: (error: unknown) => void;
  readonly limits?: Partial<OAuthLimits>;
  /** Defaults to `Bun.password.verify`. */
  readonly verifyPassword?: (password: string, hash: string) => Promise<boolean>;
};

type Pending = {
  readonly id: string;
  /** The client address key the request came from, for the per-address cap. */
  readonly ipKey: string;
  readonly csrf: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly redirectOrigin: string;
  readonly codeChallenge: string;
  readonly state: string | undefined;
  readonly expiresAt: number;
  attempts: number;
};

type CodeEntry = {
  readonly grantId: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly expiresAt: number;
  /** `burned`: presented once and failed (nothing was issued). `redeemed`: tokens were issued; presenting it again is a replay. */
  state: "fresh" | "burned" | "redeemed";
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Exact address for limits (IPv6 by /64), `undefined` when unknown. */
function limitKey(ip: string | undefined): string {
  if (ip === undefined) return "unknown";
  const groups = ip.includes(":") ? expandIpv6(ip) : undefined;
  return groups === undefined ? ip : groups.slice(0, 4).join(":");
}

/** Coarse bucket recorded in the audit log (IPv4 /24, IPv6 /48); never a full address. */
function auditBucket(ip: string | undefined): string | undefined {
  if (ip === undefined) return undefined;
  if (!ip.includes(":")) {
    const parts = ip.split(".");
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : undefined;
  }
  const groups = expandIpv6(ip);
  return groups === undefined ? undefined : `${groups.slice(0, 3).join(":")}::/48`;
}

function expandIpv6(ip: string): string[] | undefined {
  if (ip.includes(".")) return undefined;
  const halves = ip.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] === "" || halves[0] === undefined ? [] : halves[0].split(":");
  const tail = halves.length === 2 && halves[1] !== "" && halves[1] !== undefined ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  return [...head, ...Array<string>(fill).fill("0"), ...tail].map((group) => group.toLowerCase().padStart(4, "0"));
}

type BodyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "invalid" | "timeout" | "too_large" };

async function readBody(request: Request): Promise<BodyResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^[0-9]{1,16}$/.test(declared)) return { ok: false, reason: "invalid" };
    if (Number(declared) > OAUTH_BODY_LIMIT) return { ok: false, reason: "too_large" };
  }
  if (request.body === null) return { ok: true, text: "" };
  const limit = deadline(BODY_TIMEOUT_MS);
  const reader = new BoundedBodyReader(request.body, limit.signal);
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.next(OAUTH_BODY_LIMIT + 1 - total);
      if (!chunk) break;
      total += chunk.byteLength;
      if (total > OAUTH_BODY_LIMIT) return { ok: false, reason: "too_large" };
      parts.push(chunk);
    }
  } catch (error) {
    if (error instanceof UploadTimeoutError) return { ok: false, reason: "timeout" };
    return { ok: false, reason: "invalid" };
  } finally {
    limit.clear();
    await reader.cancel();
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

const mediaType = (request: Request) => (request.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";

/** Form fields; a repeated name makes the whole request invalid (`undefined`). */
function parseForm(text: string): Map<string, string> | undefined {
  const fields = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(text)) {
    if (fields.has(key)) return undefined;
    fields.set(key, value);
  }
  return fields;
}

/** A query parameter that must appear at most once. `null` when it is repeated. */
function single(params: URLSearchParams, name: string): string | undefined | null {
  const all = params.getAll(name);
  if (all.length > 1) return null;
  return all[0];
}

const CORS = { "Access-Control-Allow-Origin": "*" } as const;
const CORS_PREFLIGHT = {
  ...CORS,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "600",
} as const;

function sanitizeError(error: unknown): Error {
  const name = error instanceof Error ? error.name : "Error";
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  return new Error(`oauth handler failed (${name}${/^[A-Z0-9_]{1,40}$/.test(code) ? ` ${code}` : ""})`);
}

export type OAuthServer = {
  /** `undefined` when the path is not one of this server's (the caller routes it elsewhere). */
  readonly handle: (request: Request, peer?: PeerInfo) => Promise<Response | undefined>;
  /** Operator unlock: records it in the audit log (so a restart respects it) and clears every lockout now. */
  readonly unlock: () => void;
};

export function createOAuthServer(deps: OAuthServerDeps): OAuthServer {
  const { issuer, resource, store, projects, now } = deps;
  const limits: OAuthLimits = { ...DEFAULT_OAUTH_LIMITS, ...deps.limits };
  const verifyPassword = deps.verifyPassword ?? ((password, hash) => Bun.password.verify(password, hash));

  const metadataEndpoints = {
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
  };

  const pendings = new Map<string, Pending>();
  const codes = new Map<string, CodeEntry>();
  const passwordQueue = new SingleFlight(8);
  const throttles = new LoginThrottles({ now, globalCeiling: limits.globalFailuresPerHour });
  /** The bucket a login attempt counts against: the audit bucket of its address, or `unknown` without one. */
  const bucketOf = (ip: string | undefined): string => auditBucket(ip) ?? "unknown";
  // A restart must not hand a guesser a fresh budget: replay recent failures from the audit log, in order.
  // An `unlock` row forgets everything before it; a consent clears only the bucket it came from.
  for (const row of store.recentAudit(now() - 72 * HOUR_MS, ["login_failed", "consent_granted", "unlock"])) {
    if (row.event === "unlock") throttles.reset();
    else if (row.event === "login_failed") throttles.recordFailure(row.ipBucket ?? "unknown", row.at);
    else throttles.recordSuccess(row.ipBucket ?? "unknown");
  }
  let seenUnlock = store.latestUnlockId();
  /** An unlock written by another process (`manyforge unlock`) takes effect on the next login request. */
  function syncUnlock(): void {
    const latest = store.latestUnlockId();
    if (latest > seenUnlock) {
      seenUnlock = latest;
      throttles.reset();
    }
  }

  const registerPerIp = new WindowLimiter({ limit: limits.registerPerIpPerHour, windowMs: HOUR_MS, now });
  const registerGlobal = new WindowLimiter({ limit: limits.registerGlobalPerHour, windowMs: HOUR_MS, now });
  const authorizeGetLimit = new WindowLimiter({ limit: limits.authorizeGetPerIpPer15Min, windowMs: 15 * MINUTE_MS, now });
  const authorizePostLimit = new WindowLimiter({ limit: limits.authorizePostPerIpPer15Min, windowMs: 15 * MINUTE_MS, now });
  const authorizeGetGlobal = new WindowLimiter({ limit: limits.authorizeGetGlobalPer15Min, windowMs: 15 * MINUTE_MS, now });
  const authorizePostGlobal = new WindowLimiter({ limit: limits.authorizePostGlobalPer15Min, windowMs: 15 * MINUTE_MS, now });
  const tokenLimit = new WindowLimiter({ limit: limits.tokenPerIpPerMinute, windowMs: MINUTE_MS, now });
  const revokeLimit = new WindowLimiter({ limit: limits.revokePerIpPerMinute, windowMs: MINUTE_MS, now });

  let lastMaintenance = 0;
  /** Unapproved clients live 24 hours; expired tokens are dropped. Runs at most once a minute, from requests. */
  function maintenance(): void {
    const time = now();
    if (time - lastMaintenance < MAINTENANCE_INTERVAL_MS) return;
    lastMaintenance = time;
    store.pruneUnapproved(time - UNAPPROVED_MAX_AGE_MS);
    store.pruneExpiredTokens();
    for (const [id, pending] of pendings) if (pending.expiresAt <= time) pendings.delete(id);
    for (const [key, code] of codes) if (code.expiresAt + CODE_RETENTION_MS <= time) codes.delete(key);
  }

  function clientIp(request: Request, peer: PeerInfo | undefined): string | undefined {
    let address: string | undefined;
    try {
      address = peer?.requestIP(request)?.address;
    } catch {
      address = undefined;
    }
    return selectClientIp(address, request.headers.get("x-forwarded-for"), deps.trustedProxies);
  }

  // ---- response helpers ---------------------------------------------------------------------------

  const jsonOut = (status: number, body: unknown, extra: Record<string, string> = {}) => json(status, body, { ...CORS, ...extra });

  const oauthError = (status: number, error: string, description: string, extra: Record<string, string> = {}) =>
    jsonOut(status, { error, error_description: description }, extra);

  const rateLimited = (retryAfter: number, json_ = true) =>
    json_
      ? oauthError(429, "temporarily_unavailable", "too many requests; retry later", { "Retry-After": String(retryAfter) })
      : page(429, "Too many requests", "Too many requests were made from your address. Try again later.", { "Retry-After": String(retryAfter) });

  function page(status: number, title: string, message: string, extra: Record<string, string> = {}): Response {
    return new Response(errorPage(title, message), { status, headers: { ...pageHeaders(), ...extra } });
  }

  function consentResponse(status: number, pending: Pending, client: OAuthClient, view: { error?: string; selectedScope?: string }): Response {
    const body = consentPage({
      clientName: client.clientName,
      redirectHost: new URL(pending.redirectUri).host,
      resource,
      firstApproval: client.approvedAt === null,
      requestId: pending.id,
      csrf: pending.csrf,
      selectedScope: view.selectedScope,
      error: view.error,
    });
    return new Response(body, {
      status,
      headers: {
        ...pageHeaders([pending.redirectOrigin]),
        "Set-Cookie": `${COOKIE_NAME}=${pending.id}.${pending.csrf}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${PENDING_TTL_MS / 1000}`,
      },
    });
  }

  const clearCookie = `${COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

  function redirect(location: string, extra: Record<string, string> = {}): Response {
    return new Response(null, {
      status: 303,
      headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", ...extra },
    });
  }

  // ---- discovery ----------------------------------------------------------------------------------

  const protectedResourceMetadata = () =>
    jsonOut(200, {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      resource_name: "ManyForge",
      scopes_supported: ["manyforge"],
    });

  const authorizationServerMetadata = () =>
    jsonOut(200, {
      issuer,
      ...metadataEndpoints,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      scopes_supported: ["manyforge"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [...AUTH_METHODS],
      revocation_endpoint_auth_methods_supported: [...AUTH_METHODS],
      authorization_response_iss_parameter_supported: true,
    });

  // ---- registration (RFC 7591) --------------------------------------------------------------------

  async function register(request: Request, ip: string | undefined): Promise<Response> {
    const key = limitKey(ip);
    const wait = registerPerIp.hit(key) ?? registerGlobal.hit("*");
    if (wait !== undefined) return rateLimited(wait);
    if (mediaType(request) !== "application/json") {
      return oauthError(415, "invalid_client_metadata", "Content-Type must be application/json");
    }
    const body = await readBody(request);
    if (!body.ok) return bodyProblem(body.reason);
    let raw: unknown;
    try {
      raw = JSON.parse(body.text);
    } catch {
      return oauthError(400, "invalid_client_metadata", "the body is not valid JSON");
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return oauthError(400, "invalid_client_metadata", "the body must be a JSON object");
    }
    const parsed = OAuthClientMetadataSchema.safeParse(raw);
    if (!parsed.success) {
      const redirectProblem = parsed.error.issues.some((issue) => issue.path[0] === "redirect_uris");
      return oauthError(400, redirectProblem ? "invalid_redirect_uri" : "invalid_client_metadata", "the client metadata is not valid");
    }
    const metadata = parsed.data;

    const redirectUris: string[] = [];
    for (const uri of metadata.redirect_uris) {
      if (!checkRedirectUri(uri).ok) {
        return oauthError(400, "invalid_redirect_uri", "redirect URIs must be https, or http on a loopback address, without fragment or credentials");
      }
      if (!redirectUris.includes(uri)) redirectUris.push(uri);
    }
    if (redirectUris.length < 1 || redirectUris.length > 5) {
      return oauthError(400, "invalid_redirect_uri", "register between 1 and 5 distinct redirect URIs");
    }

    const method = metadata.token_endpoint_auth_method ?? "client_secret_basic"; // RFC 7591 default
    if (!(AUTH_METHODS as readonly string[]).includes(method)) {
      return oauthError(400, "invalid_client_metadata", "unsupported token_endpoint_auth_method");
    }
    // RFC 7591 defaults to authorization_code alone; this server's documented default also includes
    // refresh_token, which is what MCP clients expect when they leave the field out.
    const grantTypes = metadata.grant_types ?? ["authorization_code", "refresh_token"];
    if (
      grantTypes.length === 0 ||
      new Set(grantTypes).size !== grantTypes.length ||
      !grantTypes.every((type) => type === "authorization_code" || type === "refresh_token") ||
      !grantTypes.includes("authorization_code")
    ) {
      return oauthError(400, "invalid_client_metadata", "grant_types must be authorization_code, optionally with refresh_token");
    }
    const responseTypes = metadata.response_types ?? ["code"];
    if (responseTypes.length !== 1 || responseTypes[0] !== "code") {
      return oauthError(400, "invalid_client_metadata", "response_types must be [\"code\"]");
    }
    const name = metadata.client_name ?? "Unnamed client";
    if (name.length < 1 || name.length > 100 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name) || name !== name.normalize("NFC")) {
      return oauthError(400, "invalid_client_metadata", "client_name must be 1 to 100 printable characters");
    }

    maintenance();
    if (store.countUnapproved() >= limits.maxUnapprovedClients || store.countApproved() >= limits.maxApprovedClients) {
      return oauthError(429, "temporarily_unavailable", "too many registered clients; try again later", { "Retry-After": "3600" });
    }
    const registered = store.registerClient(
      { authMethod: method as AuthMethod, clientName: name, redirectUris, grantTypes: grantTypes as ("authorization_code" | "refresh_token")[] },
      auditContext(ip),
    );
    return jsonOut(201, {
      client_id: registered.clientId,
      client_id_issued_at: Math.floor(registered.createdAt / 1000),
      ...(registered.clientSecret !== null ? { client_secret: registered.clientSecret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ["code"],
      token_endpoint_auth_method: method,
    });
  }

  function bodyProblem(reason: "invalid" | "timeout" | "too_large"): Response {
    if (reason === "too_large") return oauthError(413, "invalid_request", "the request body is too large");
    if (reason === "timeout") return oauthError(408, "invalid_request", "the request body timed out");
    return oauthError(400, "invalid_request", "the request body is malformed");
  }

  const auditContext = (ip: string | undefined) => {
    const ipBucket = auditBucket(ip);
    return ipBucket === undefined ? {} : { ipBucket };
  };

  // ---- authorization endpoint ---------------------------------------------------------------------

  function authorizationRedirect(
    pending: Pick<Pending, "redirectUri" | "state">,
    params: Record<string, string>,
    extra: Record<string, string> = {},
  ): Response {
    return redirect(withParams(pending.redirectUri, { ...params, state: pending.state, iss: issuer }), extra);
  }

  /** Drops the oldest pending requests matching `match` until fewer than `cap` remain, making room for one more. */
  function evictPending(match: (pending: Pending) => boolean, cap: number): void {
    const mine = [...pendings.values()].filter(match); // insertion order: oldest first
    while (mine.length >= cap) {
      const oldest = mine.shift();
      if (oldest !== undefined) pendings.delete(oldest.id);
    }
  }

  function authorizeGet(request: Request, url: URL, ip: string | undefined): Response {
    const key = limitKey(ip);
    const wait = authorizeGetLimit.hit(key) ?? authorizeGetGlobal.hit("*");
    if (wait !== undefined) return rateLimited(wait, false);
    syncUnlock();
    maintenance();
    const params = url.searchParams;

    // 1. The client and redirect URI decide whether an error may be sent anywhere. Until both are
    // proven, every failure is a page, never a redirect.
    const clientId = single(params, "client_id");
    const client = typeof clientId === "string" ? store.getClient(clientId) : undefined;
    if (client === undefined || client.revokedAt !== null) {
      return page(400, "Unknown application", "This application is not registered here. Start again from the application.");
    }
    const redirectUri = single(params, "redirect_uri");
    if (typeof redirectUri !== "string" || !client.redirectUris.includes(redirectUri)) {
      return page(400, "Invalid redirect", "The return address does not match the one this application registered.");
    }
    const check = checkRedirectUri(redirectUri);
    if (!check.ok) return page(400, "Invalid redirect", "The return address does not match the one this application registered.");

    // 2. Errors in the request. Anybody can register a client and point it at any https address, so a
    // client the operator has never approved must not become a redirector either: its errors are pages.
    // Only after the operator approved it once are RFC 6749 error redirects sent.
    const approved = client.approvedAt !== null;
    const fail = (state: string | undefined, error: string, description: string, pageMessage: string): Response =>
      approved
        ? authorizationRedirect({ redirectUri, state }, { error, error_description: description })
        : page(400, "Invalid request", pageMessage);
    const stateValue = single(params, "state");
    if (stateValue === null || (typeof stateValue === "string" && stateValue.length > MAX_STATE_LENGTH)) {
      return fail(undefined, "invalid_request", "state is invalid", "The request carries an invalid state value. Start again from the application.");
    }
    if (single(params, "response_type") !== "code") {
      return fail(stateValue, "unsupported_response_type", "response_type must be code", "The application asked for an unsupported response type.");
    }
    const challenge = single(params, "code_challenge");
    if (typeof challenge !== "string" || !CODE_CHALLENGE.test(challenge)) {
      return fail(stateValue, "invalid_request", "a valid S256 code_challenge is required", "The application did not send a valid PKCE code challenge.");
    }
    if (single(params, "code_challenge_method") !== "S256") {
      return fail(stateValue, "invalid_request", "code_challenge_method must be S256", "The application must use the S256 PKCE method.");
    }
    // RFC 8707 `resource` is optional here (some MCP clients omit it): absent means this server's one
    // resource, and the grant is bound to it either way. Present, it must match exactly, once.
    const requested = params.getAll("resource");
    if (requested.length > 1 || (requested.length === 1 && requested[0] !== resource)) {
      return fail(stateValue, "invalid_target", "resource must be the MCP endpoint of this server", "The application asked for a resource this server does not offer.");
    }

    const locked = throttles.lockedForSeconds(bucketOf(ip));
    if (locked > 0) {
      return page(429, "Sign-in locked", "Too many wrong passwords were entered. Try again later.", { "Retry-After": String(locked) });
    }

    const time = now();
    if (pendings.size >= MAX_PENDING) {
      for (const [id, pending] of pendings) if (pending.expiresAt <= time) pendings.delete(id);
      while (pendings.size >= MAX_PENDING) {
        const oldest = pendings.keys().next();
        if (oldest.done) break;
        pendings.delete(oldest.value);
      }
    }
    // One client or one address cannot crowd out everybody else's pending requests.
    evictPending((pending) => pending.clientId === client.clientId, limits.maxPendingPerClient);
    evictPending((pending) => pending.ipKey === key, limits.maxPendingPerIp);
    const pending: Pending = {
      id: randomToken(24),
      ipKey: key,
      csrf: randomToken(24),
      clientId: client.clientId,
      redirectUri,
      redirectOrigin: check.origin,
      codeChallenge: challenge,
      state: stateValue,
      expiresAt: time + PENDING_TTL_MS,
      attempts: 0,
    };
    pendings.set(pending.id, pending);
    return consentResponse(200, pending, client, {});
  }

  /** `Origin` must be this issuer, or (when the browser sends none or `null`, as `no-referrer` pages do) `Sec-Fetch-Site: same-origin`. */
  function sameOriginPost(request: Request): boolean {
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite !== null && fetchSite !== "same-origin") return false;
    const origin = request.headers.get("origin");
    if (origin === issuer) return true;
    return (origin === null || origin === "null") && fetchSite === "same-origin";
  }

  function readCookie(request: Request): string | undefined {
    const header = request.headers.get("cookie");
    if (header === null) return undefined;
    let found: string | undefined;
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index < 0 || part.slice(0, index).trim() !== COOKIE_NAME) continue;
      if (found !== undefined) return undefined; // two cookies of that name: refuse to guess
      found = part.slice(index + 1).trim();
    }
    return found;
  }

  async function authorizePost(request: Request, ip: string | undefined): Promise<Response> {
    const wait = authorizePostLimit.hit(limitKey(ip)) ?? authorizePostGlobal.hit("*");
    if (wait !== undefined) return rateLimited(wait, false);
    syncUnlock();
    if (!sameOriginPost(request)) return page(403, "Request refused", "This form can only be submitted from the ManyForge page that showed it.");
    if (mediaType(request) !== "application/x-www-form-urlencoded") return page(415, "Request refused", "Unsupported content type.");
    const body = await readBody(request);
    if (!body.ok) return page(body.reason === "too_large" ? 413 : 400, "Request refused", "The request could not be read.");
    const form = parseForm(body.text);
    if (form === undefined) return page(400, "Request refused", "The request could not be read.");

    const rid = form.get("rid") ?? "";
    const csrf = form.get("csrf") ?? "";
    const cookie = readCookie(request);
    const pending = pendings.get(rid);
    if (cookie === undefined || rid === "" || csrf === "" || !safeEqual(cookie, `${rid}.${csrf}`) || pending === undefined || !safeEqual(pending.csrf, csrf)) {
      return page(403, "Session expired", "This authorization request is no longer valid. Start again from the application.");
    }
    if (pending.expiresAt <= now()) {
      pendings.delete(rid);
      return page(403, "Session expired", "This authorization request is no longer valid. Start again from the application.");
    }
    const client = store.getClient(pending.clientId);
    if (client === undefined || client.revokedAt !== null) {
      pendings.delete(rid);
      return page(400, "Unknown application", "This application is no longer registered here.");
    }

    const decision = form.get("decision");
    if (decision === "deny") {
      pendings.delete(rid);
      // A client nobody approved is never redirected to, and its denial is not worth a log row (anybody
      // can register clients and start requests, so that would be a way to fill the audit log).
      if (client.approvedAt === null) {
        return page(200, "Access denied", "You denied this request. You can close this window.", { "Set-Cookie": clearCookie });
      }
      store.audit({ event: "consent_denied", clientId: client.clientId, ...auditContext(ip) });
      return authorizationRedirect(
        pending,
        { error: "access_denied", error_description: "the operator denied the request" },
        { "Set-Cookie": clearCookie },
      );
    }
    if (decision !== "allow") return page(400, "Request refused", "The request could not be read.");

    const bucket = bucketOf(ip);
    const locked = throttles.lockedForSeconds(bucket);
    if (locked > 0) {
      pendings.delete(rid);
      return page(429, "Sign-in locked", "Too many wrong passwords were entered. Try again later.", { "Retry-After": String(locked), "Set-Cookie": clearCookie });
    }

    const choice = form.get("scope") ?? "";
    const parsedScope = parseScope(choice, (form.get("project_id") ?? "").trim());
    const password = form.get("password") ?? "";
    if (!parsedScope.ok) return consentResponse(400, pending, client, { error: parsedScope.message, selectedScope: choice });
    const scope = parsedScope.scope;
    if (password === "" || password.length > OPERATOR_PASSWORD_MAX_LENGTH) {
      return consentResponse(400, pending, client, { error: "Enter the operator password.", selectedScope: choice });
    }

    pending.attempts += 1;
    const attempt = pending.attempts;
    if (attempt > MAX_PASSWORD_ATTEMPTS) {
      pendings.delete(rid);
      return page(403, "Too many attempts", "Too many incorrect attempts for this request. Start again from the application.", { "Set-Cookie": clearCookie });
    }
    const queued = passwordQueue.run(() => verifyPassword(password, deps.operatorPasswordHash));
    if (queued === undefined) {
      pending.attempts -= 1;
      return page(503, "Busy", "The server is busy. Try again in a moment.", { "Retry-After": "5" });
    }
    let valid: boolean;
    try {
      valid = await queued;
    } catch (error) {
      deps.onInternalError(sanitizeError(error));
      return page(500, "Something went wrong", "The password could not be checked.");
    }
    if (!pendings.has(rid)) return page(403, "Session expired", "This authorization request is no longer valid. Start again from the application.");

    if (!valid) {
      store.audit({ event: "login_failed", clientId: client.clientId, ...auditContext(ip) });
      const lock = throttles.recordFailure(bucket);
      if (lock !== undefined) {
        pendings.delete(rid);
        store.audit({ event: "lockout", ...auditContext(ip) });
        return page(429, "Sign-in locked", "Too many wrong passwords were entered. Try again later.", {
          "Retry-After": String(Math.ceil(lock.lockMs / 1000)),
          "Set-Cookie": clearCookie,
        });
      }
      if (attempt >= MAX_PASSWORD_ATTEMPTS) {
        pendings.delete(rid);
        return page(403, "Too many attempts", "Too many incorrect attempts for this request. Start again from the application.", { "Set-Cookie": clearCookie });
      }
      return consentResponse(403, pending, client, {
        error: `Incorrect password. ${MAX_PASSWORD_ATTEMPTS - attempt} attempt${MAX_PASSWORD_ATTEMPTS - attempt === 1 ? "" : "s"} left for this request.`,
        selectedScope: choice,
      });
    }

    // The operator is who they say they are. Only now is a project id looked at: before this point the
    // form gives no sign of which projects exist.
    throttles.recordSuccess(bucket);
    if (scope.kind === "project" && !projects.projectExists(scope.projectId)) {
      pending.attempts -= 1; // a right password with a mistyped project id is not a spent attempt
      return consentResponse(400, pending, client, { error: "No project has that id. Check it and enter the password again.", selectedScope: choice });
    }
    pendings.delete(rid);
    const approved = store.approveClient(client.clientId);
    if (!approved.ok) return page(400, "Unknown application", "This application is no longer registered here.", { "Set-Cookie": clearCookie });
    const granted = store.createGrant({ clientId: client.clientId, scope, resource });
    if (!granted.ok) {
      return page(400, "Could not grant access", "The chosen project no longer exists. Start again from the application.", { "Set-Cookie": clearCookie });
    }
    store.audit({ event: "consent_granted", clientId: client.clientId, grantId: granted.grantId, ...auditContext(ip) });

    const code = randomToken(32);
    storeCode(code, {
      grantId: granted.grantId,
      clientId: client.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      expiresAt: now() + CODE_TTL_MS,
      state: "fresh",
    });
    return redirect(withParams(pending.redirectUri, { code, state: pending.state, iss: issuer }), { "Set-Cookie": clearCookie });
  }

  type ScopeChoice = { readonly ok: true; readonly scope: { kind: "admin" } | { kind: "project"; projectId: string } } | { readonly ok: false; readonly message: string };

  /** The access the operator picked: all projects, or one project by its id (its existence is checked later). */
  function parseScope(choice: string, projectId: string): ScopeChoice {
    if (choice === "admin") return { ok: true, scope: { kind: "admin" } };
    if (choice === "project") {
      if (projectId === "") return { ok: false, message: "Enter the id of the project." };
      if (!PROJECT_ID.test(projectId)) return { ok: false, message: "That is not a project id." };
      return { ok: true, scope: { kind: "project", projectId } };
    }
    return { ok: false, message: "Choose how much access to give." };
  }

  function storeCode(code: string, entry: CodeEntry): void {
    const time = now();
    if (codes.size >= MAX_CODES) {
      for (const [key, value] of codes) if (value.expiresAt + CODE_RETENTION_MS <= time) codes.delete(key);
      while (codes.size >= MAX_CODES) {
        const oldest = codes.keys().next();
        if (oldest.done) break;
        codes.delete(oldest.value);
      }
    }
    codes.set(sha256(code).toString("hex"), entry);
  }

  // ---- client authentication, token and revocation ------------------------------------------------

  type ClientAuth =
    | { readonly ok: true; readonly client: OAuthClient }
    | { readonly ok: false; readonly response: Response };

  function invalidClient(viaHeader: boolean): ClientAuth {
    return {
      ok: false,
      response: oauthError(
        viaHeader ? 401 : 400,
        "invalid_client",
        "client authentication failed",
        viaHeader ? { "WWW-Authenticate": 'Basic realm="manyforge", charset="UTF-8"' } : {},
      ),
    };
  }

  function formDecode(value: string): string | undefined {
    try {
      return decodeURIComponent(value.replace(/\+/g, "%20"));
    } catch {
      return undefined;
    }
  }

  /** RFC 6749 §2.3: HTTP Basic, or `client_id` (+ `client_secret`) in the body; never both. The method must be the registered one. */
  function authenticateClient(request: Request, form: Map<string, string>): ClientAuth {
    const header = request.headers.get("authorization");
    let presentedId: string | undefined;
    let presentedSecret: string | undefined;
    let method: AuthMethod;
    if (header !== null) {
      const match = /^Basic ([A-Za-z0-9+/=]{1,2048})$/i.exec(header);
      if (match === null || form.has("client_secret")) return invalidClient(true);
      let decoded: string;
      try {
        decoded = Buffer.from(match[1] as string, "base64").toString("utf8");
      } catch {
        return invalidClient(true);
      }
      const colon = decoded.indexOf(":");
      if (colon < 0) return invalidClient(true);
      presentedId = formDecode(decoded.slice(0, colon));
      presentedSecret = formDecode(decoded.slice(colon + 1));
      if (presentedId === undefined || presentedSecret === undefined) return invalidClient(true);
      const bodyId = form.get("client_id");
      if (bodyId !== undefined && bodyId !== presentedId) return invalidClient(true);
      method = "client_secret_basic";
    } else {
      presentedId = form.get("client_id");
      presentedSecret = form.get("client_secret");
      method = presentedSecret === undefined ? "none" : "client_secret_post";
    }
    const viaHeader = header !== null;
    const client = presentedId === undefined ? undefined : store.getClient(presentedId);
    if (client === undefined || client.revokedAt !== null || client.approvedAt === null) return invalidClient(viaHeader);
    if (client.authMethod !== method) return invalidClient(viaHeader);
    if (method !== "none" && (presentedSecret === undefined || !store.verifyClientSecret(client.clientId, presentedSecret))) {
      return invalidClient(viaHeader);
    }
    return { ok: true, client };
  }

  const tokenResponse = (pair: { accessToken: string; refreshToken: string | null; accessExpiresAt: number }) =>
    jsonOut(
      200,
      {
        access_token: pair.accessToken,
        token_type: "Bearer",
        expires_in: Math.max(1, Math.floor((pair.accessExpiresAt - now()) / 1000)),
        ...(pair.refreshToken !== null ? { refresh_token: pair.refreshToken } : {}),
      },
      { Pragma: "no-cache" },
    );

  async function formBody(request: Request): Promise<{ ok: true; form: Map<string, string> } | { ok: false; response: Response }> {
    if (mediaType(request) !== "application/x-www-form-urlencoded") {
      return { ok: false, response: oauthError(415, "invalid_request", "Content-Type must be application/x-www-form-urlencoded") };
    }
    const body = await readBody(request);
    if (!body.ok) return { ok: false, response: bodyProblem(body.reason) };
    const form = parseForm(body.text);
    if (form === undefined) return { ok: false, response: oauthError(400, "invalid_request", "a parameter was repeated") };
    return { ok: true, form };
  }

  async function token(request: Request, ip: string | undefined): Promise<Response> {
    const wait = tokenLimit.hit(limitKey(ip));
    if (wait !== undefined) return rateLimited(wait);
    maintenance();
    const parsed = await formBody(request);
    if (!parsed.ok) return parsed.response;
    const { form } = parsed;
    const grantType = form.get("grant_type");
    if (grantType !== "authorization_code" && grantType !== "refresh_token") {
      return oauthError(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
    }
    const auth = authenticateClient(request, form);
    if (!auth.ok) return auth.response;
    const { client } = auth;

    const requestedResource = form.get("resource");
    if (requestedResource !== undefined && requestedResource !== resource) {
      return oauthError(400, "invalid_target", "resource must be the MCP endpoint of this server");
    }

    if (grantType === "refresh_token") {
      // Only a client that registered the refresh_token grant may use it (RFC 6749 section 5.2).
      if (!client.grantTypes.includes("refresh_token")) {
        return oauthError(400, "unauthorized_client", "this client did not register the refresh_token grant");
      }
      const refresh = form.get("refresh_token");
      if (refresh === undefined || refresh === "") return oauthError(400, "invalid_request", "refresh_token is required");
      const result = store.rotateRefresh(refresh, client.clientId, resource, auditContext(ip));
      if (!result.ok) {
        return result.error === "refresh_not_allowed"
          ? oauthError(400, "unauthorized_client", "this client did not register the refresh_token grant")
          : oauthError(400, "invalid_grant", "the refresh token is invalid, expired or revoked");
      }
      return tokenResponse(result);
    }

    // authorization_code
    const code = form.get("code");
    const redirectUri = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    if (code === undefined || code === "") return oauthError(400, "invalid_request", "code is required");
    if (redirectUri === undefined || redirectUri === "") return oauthError(400, "invalid_request", "redirect_uri is required");
    if (verifier === undefined || !CODE_VERIFIER.test(verifier)) {
      return oauthError(400, "invalid_request", "code_verifier is required (43 to 128 URL-safe characters)");
    }
    const key = sha256(code).toString("hex");
    const entry = codes.get(key);
    const time = now();
    const invalidGrant = () => oauthError(400, "invalid_grant", "the authorization code is invalid, expired or already used");
    if (entry === undefined) return invalidGrant();
    if (entry.clientId !== client.clientId) return invalidGrant(); // a code issued to someone else
    if (entry.state === "burned") return invalidGrant();
    if (entry.state === "redeemed") {
      // Replay: the code was redeemed before, so whatever it produced may be in a thief's hands.
      store.revokeGrant(entry.grantId, "code_reuse", auditContext(ip));
      store.audit({ event: "code_reuse", clientId: entry.clientId, grantId: entry.grantId, ...auditContext(ip) });
      return invalidGrant();
    }
    if (entry.expiresAt <= time) return invalidGrant();
    // Single use from here on, whatever the outcome below.
    entry.state = "burned";
    if (entry.redirectUri !== redirectUri) return invalidGrant();
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    if (!safeEqual(challenge, entry.codeChallenge)) return invalidGrant();
    const pair = store.issuePair(entry.grantId, auditContext(ip));
    if (!pair.ok) return invalidGrant();
    entry.state = "redeemed";
    return tokenResponse(pair);
  }

  async function revoke(request: Request, ip: string | undefined): Promise<Response> {
    const wait = revokeLimit.hit(limitKey(ip));
    if (wait !== undefined) return rateLimited(wait);
    const parsed = await formBody(request);
    if (!parsed.ok) return parsed.response;
    const auth = authenticateClient(request, parsed.form);
    if (!auth.ok) return auth.response;
    const secret = parsed.form.get("token");
    if (secret === undefined || secret === "") return oauthError(400, "invalid_request", "token is required");
    // RFC 7009: the answer is 200 whether or not anything was revoked.
    store.revokeByToken(secret, auth.client.clientId, auditContext(ip));
    return new Response(null, { status: 200, headers: { ...CORS, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }

  // ---- routing ------------------------------------------------------------------------------------

  const preflight = () => new Response(null, { status: 204, headers: CORS_PREFLIGHT });
  const notAllowed = (allow: string, cors: boolean) =>
    new Response(null, { status: 405, headers: { Allow: allow, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(cors ? CORS : {}) } });

  async function dispatch(request: Request, peer: PeerInfo | undefined, path: string, url: URL): Promise<Response | undefined> {
    const method = request.method;
    const ip = clientIp(request, peer);
    const routes: Record<string, { allow: string; cors: boolean; run: () => Promise<Response> | Response }> = {
      "/.well-known/oauth-protected-resource": { allow: "GET", cors: true, run: protectedResourceMetadata },
      "/.well-known/oauth-protected-resource/mcp": { allow: "GET", cors: true, run: protectedResourceMetadata },
      "/.well-known/oauth-authorization-server": { allow: "GET", cors: true, run: authorizationServerMetadata },
      [STYLESHEET_PATH]: {
        allow: "GET",
        cors: false,
        run: () =>
          new Response(STYLESHEET, {
            headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
          }),
      },
      "/oauth/register": { allow: "POST", cors: true, run: () => register(request, ip) },
      "/oauth/token": { allow: "POST", cors: true, run: () => token(request, ip) },
      "/oauth/revoke": { allow: "POST", cors: true, run: () => revoke(request, ip) },
      "/oauth/authorize": {
        allow: "GET, POST",
        cors: false,
        run: () => (method === "GET" ? authorizeGet(request, url, ip) : authorizePost(request, ip)),
      },
    };
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (route === undefined) return undefined;
    if (method === "OPTIONS" && route.cors) return preflight();
    const allowed = route.allow.split(", ");
    if (!allowed.includes(method)) return notAllowed(route.allow, route.cors);
    return route.run();
  }

  return {
    unlock: () => {
      store.audit({ event: "unlock" });
      seenUnlock = store.latestUnlockId();
      throttles.reset();
    },
    handle: async (request, peer) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (!path.startsWith("/oauth/") && !path.startsWith("/.well-known/oauth-")) return undefined;
      try {
        return await dispatch(request, peer, path, url);
      } catch (error) {
        deps.onInternalError(sanitizeError(error));
        return json(500, { error: "server_error", error_description: "internal error" }, CORS);
      }
    },
  };
}
