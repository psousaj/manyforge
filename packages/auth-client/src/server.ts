/** The signed-in user of the current request, as the ManyForge gateway resolved it. It carries no session token. */
export type GatewayUser = {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly emailVerified: boolean;
  readonly sessionId: string;
  /** ISO 8601 UTC instant at which the session ends; always in the future when returned by {@link getUser}. */
  readonly expiresAt: string;
};

const STATE_HEADER = "x-manyforge-auth-state";
const USER_HEADER = "x-manyforge-auth-user";
/** The gateway's payload is well under 1 KiB; anything near this size is not from it. */
const MAX_ENCODED_LENGTH = 8192;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** What `Date.prototype.toISOString` produces for the years the gateway can emit. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function decodeBase64url(encoded: string): string | undefined {
  if (encoded.length === 0 || encoded.length > MAX_ENCODED_LENGTH || encoded.length % 4 === 1 || !BASE64URL.test(encoded)) return undefined;
  const standard = encoded.replaceAll("-", "+").replaceAll("_", "/");
  try {
    const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
    // Reject non-canonical spellings (non-zero trailing bits): the gateway never produces them.
    if (btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") !== encoded) return undefined;
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/**
 * The user the ManyForge gateway resolved for this request, or `null`. Call it from the server code of
 * an Astro SSR or Elysia site hosted by ManyForge.
 *
 * **Trust model.** The ManyForge gateway reads the visitor's session cookie, resolves it and hands the
 * result to your app in the `x-manyforge-auth-state` and `x-manyforge-auth-user` request headers. It
 * removes every `x-manyforge-*` header the client sent and never forwards the session cookie, and your
 * app is reachable only through the gateway, so the headers are trustworthy there. They are plain
 * headers, not signed: this function validates their form, not their origin. Call it only on requests
 * that came through the gateway. If your server is also reachable another way (a local dev server, a
 * port exposed outside ManyForge, a different proxy), a client can send these headers itself and be
 * treated as any user.
 *
 * Fails closed: the result is `null` unless the state is exactly `authenticated` and the user header is
 * a well-formed, canonical base64url JSON object with every field of {@link GatewayUser} and an
 * `expiresAt` that is a valid ISO instant still in the future. It never throws. `null` also covers
 * `anonymous`, `unavailable` and `disabled`; treat all of them as "not signed in" and do not retry in a
 * loop. Fields it does not know are dropped.
 */
export function getUser(request: Request): GatewayUser | null {
  if (request.headers.get(STATE_HEADER) !== "authenticated") return null;
  const encoded = request.headers.get(USER_HEADER);
  if (encoded === null) return null;
  const json = decodeBase64url(encoded);
  if (json === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { userId, email, name, emailVerified, sessionId, expiresAt } = value as Record<string, unknown>;
  if (!text(userId) || !text(email) || typeof name !== "string" || typeof emailVerified !== "boolean" || !text(sessionId)) return null;
  if (typeof expiresAt !== "string" || !ISO_INSTANT.test(expiresAt)) return null;
  const expiry = Date.parse(expiresAt);
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString() !== expiresAt || expiry <= Date.now()) return null;
  return { userId, email, name, emailVerified, sessionId, expiresAt };
}
