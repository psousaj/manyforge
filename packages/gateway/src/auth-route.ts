/**
 * `/api/auth` and `/api/auth/*` on site and preview hosts: the one place tenant-controlled HTTP
 * reaches ManyForge Auth (ADR 0008). The gateway owns everything between the socket and the auth
 * service, and the auth service (behind {@link AuthRoutes}) never sees the original request:
 *
 * - the path is reserved on the raw request target before any artifact lookup, so a file in an
 *   artifact can never answer it, whether auth is on or off (an empty 404 when off);
 * - the project comes only from the validated host (site) or the preview cookie plus the preview
 *   store (preview), never from the request;
 * - the request handed on is rebuilt from scratch: `https://<validated authority><raw path+query>`,
 *   an allowlist of headers, the preview cookie removed, a bounded body, and a single trusted
 *   `x-manyforge-client-ip` the gateway computes (clients cannot set it);
 * - the response is filtered: only `__Host-mf_auth.*` cookies pass, no CORS headers, never cached.
 *
 * Better Auth itself is not imported here.
 */
import { isIP } from "node:net";
import { PREVIEW_COOKIE_NAME } from "./access";
import { parseServePath, type RequestTarget } from "./path";
import { bare } from "./serve";

export const AUTH_PATH_PREFIX = "/api/auth";
/** Header the auth service reads the client address from. Must match `CLIENT_IP_HEADER` in auth-service. */
export const CLIENT_IP_HEADER = "x-manyforge-client-ip";
/** Only cookies with this name prefix leave the gateway. */
export const AUTH_COOKIE_NAME_PREFIX = "__Host-mf_auth.";
/**
 * The name the auth cookies had before they became `__Host-` (a `__Secure-` cookie can be shadowed by a sibling host's
 * `Domain` cookie). Never accepted or emitted any more; a tenant still may not set it. No deployment exposed auth under
 * the old name (customer exposure is not approved), so there is no migration window: such a session simply ends.
 */
export const LEGACY_AUTH_COOKIE_NAME_PREFIX = "__Secure-mf_auth.";
export const MAX_AUTH_BODY_BYTES = 16 * 1024;
export const AUTH_BODY_TIMEOUT_MS = 10_000;

/** What the gateways need from the auth service. Narrow on purpose. */
export type AuthRoutes = {
  handle(projectId: string, request: Request, options?: { readonly surface: "site" | "preview" }): Promise<Response>;
};

/** The part of Bun's `Server` that tells us who is connected. */
export type PeerInfo = {
  requestIP(request: Request): { readonly address: string } | null | undefined;
  /** Bun's per-request idle timeout; the proxy raises it for proxied requests. */
  timeout?(request: Request, seconds: number): void;
};

export type AuthPathKind = "none" | "auth" | "invalid";

/**
 * Classifies the raw (still encoded) request path. `auth` is exactly `/api/auth` or
 * `/api/auth/...`; `/api/authx` is not reserved. A reserved path that is not a plain relative path
 * (encoded slash, dot segment, control character, empty segment) is `invalid`, and so is any other
 * spelling of the reserved prefix (`/api/%61uth/...`), so nothing slips past by encoding.
 */
export function classifyAuthPath(rawPath: string): AuthPathKind {
  const parsed = parseServePath(rawPath);
  if (rawPath === AUTH_PATH_PREFIX || rawPath.startsWith(`${AUTH_PATH_PREFIX}/`)) {
    return parsed === undefined ? "invalid" : "auth";
  }
  if (parsed !== undefined && parsed.segments[0] === "api" && parsed.segments[1] === "auth") return "invalid";
  return "none";
}

/**
 * Endpoints that only make sense on the site host: social sign-in and its callback (the callback URL
 * is the site's), account linking, and the ones that hand out or refresh a provider's tokens or
 * profile for the signed-in user (`/get-access-token`, `/refresh-token`, `/account-info`,
 * `/list-accounts`). Names are those of better-auth 1.7.30's core routes. Matched
 * case-insensitively and with or without a trailing segment.
 */
const SITE_ONLY =
  /^\/api\/auth\/(?:sign-in\/(?:social|oauth2)|callback|link-social|oauth2|get-access-token|refresh-token|account-info|list-accounts)(?:\/|$)/i;

/** Canonical text of an IP literal (IPv4-mapped IPv6 as IPv4), or `undefined` when it is not one. */
export function canonicalIp(value: string): string | undefined {
  const text = value.trim();
  const kind = isIP(text);
  if (kind === 4) return text;
  if (kind !== 6) return undefined;
  let host: string;
  try {
    host = new URL(`http://[${text}]`).hostname.slice(1, -1);
  } catch {
    return undefined; // e.g. a zone id
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const high = parseInt(mapped[1] as string, 16);
    const low = parseInt(mapped[2] as string, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return host;
}

/**
 * The client address rate limits are keyed on. It is the connection's peer unless the peer is a
 * trusted proxy; then it is the rightmost `X-Forwarded-For` entry that is not itself a trusted
 * proxy. A malformed entry stops the walk and the peer is used, so a spoofed or garbled header can
 * only ever collapse clients onto the proxy's address, never choose one. `trusted` holds canonical
 * addresses.
 */
export function selectClientIp(
  peer: string | undefined,
  forwardedFor: string | null,
  trusted: ReadonlySet<string>,
): string | undefined {
  const peerIp = peer === undefined ? undefined : canonicalIp(peer);
  if (peerIp === undefined || !trusted.has(peerIp) || forwardedFor === null) return peerIp;
  const entries = forwardedFor.split(",");
  for (let index = entries.length - 1; index >= 0; index--) {
    const ip = canonicalIp(entries[index] as string);
    if (ip === undefined) return peerIp;
    if (!trusted.has(ip)) return ip;
  }
  return peerIp;
}

const FORWARDED_HEADERS = [
  "content-type",
  "origin",
  "referer",
  "user-agent",
  "accept",
  "accept-language",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
] as const;

/** `Cookie` without the preview access cookie (a gateway credential the auth service must not see). */
function withoutPreviewCookie(header: string | null): string | undefined {
  if (header === null) return undefined;
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "" && part.slice(0, Math.max(part.indexOf("="), 0)).trim() !== PREVIEW_COOKIE_NAME);
  return kept.length === 0 ? undefined : kept.join("; ");
}

type Body = Uint8Array | "too_large" | "timeout";

async function readBody(stream: ReadableStream<Uint8Array> | null): Promise<Body> {
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), AUTH_BODY_TIMEOUT_MS);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result === "timeout") return "timeout";
      if (result.done) break;
      total += result.value.byteLength;
      if (total > MAX_AUTH_BODY_BYTES) return "too_large";
      chunks.push(result.value);
    }
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

function respond(status: number, preview: boolean, extra?: Record<string, string>): Response {
  return bare(status, { ...(preview ? { "X-Robots-Tag": "noindex" } : {}), ...extra });
}

function filterResponse(upstream: Response, preview: boolean): Response {
  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    if (name === "set-cookie" || name.startsWith("access-control-")) continue;
    if (["cache-control", "x-content-type-options", "x-robots-tag", "connection", "keep-alive", "transfer-encoding"].includes(name)) continue;
    headers.append(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) {
    const name = cookie.slice(0, Math.max(cookie.indexOf("="), 0)).trim();
    if (name.startsWith(AUTH_COOKIE_NAME_PREFIX)) headers.append("Set-Cookie", cookie);
  }
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  if (preview) headers.set("X-Robots-Tag", "noindex");
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

export type ForwardAuthInput = {
  readonly auth: AuthRoutes;
  readonly projectId: string;
  readonly request: Request;
  readonly target: RequestTarget;
  readonly surface: "site" | "preview";
  readonly peer: PeerInfo | undefined;
  /** Canonical addresses of trusted reverse proxies. */
  readonly trustedProxies: ReadonlySet<string>;
};

/** Validates, rebuilds and forwards one auth request, and filters the answer. */
export async function forwardAuth(input: ForwardAuthInput): Promise<Response> {
  const { auth, projectId, request, target, surface } = input;
  const preview = surface === "preview";
  if (request.method !== "GET" && request.method !== "POST") return respond(405, preview, { Allow: "GET, POST" });
  if (preview && SITE_ONLY.test(target.rawPath)) return respond(404, preview);

  let body: Uint8Array | undefined;
  if (request.method === "POST") {
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      if (!/^[0-9]{1,16}$/.test(declared)) return respond(400, preview);
      if (Number(declared) > MAX_AUTH_BODY_BYTES) return respond(413, preview);
    }
    const read = await readBody(request.body);
    if (read === "too_large") return respond(413, preview);
    if (read === "timeout") return respond(408, preview);
    body = read;
  }

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const cookie = withoutPreviewCookie(request.headers.get("cookie"));
  if (cookie !== undefined) headers.set("cookie", cookie);
  const clientIp = selectClientIp(
    input.peer?.requestIP(request)?.address,
    request.headers.get("x-forwarded-for"),
    input.trustedProxies,
  );
  if (clientIp !== undefined) headers.set(CLIENT_IP_HEADER, clientIp);

  let rebuilt: Request;
  try {
    const query = target.rawQuery === undefined ? "" : `?${target.rawQuery}`;
    rebuilt = new Request(`https://${target.authority}${target.rawPath}${query}`, {
      method: request.method,
      headers,
      ...(body !== undefined && body.byteLength > 0 ? { body } : {}),
    });
  } catch {
    return respond(400, preview);
  }
  return filterResponse(await auth.handle(projectId, rebuilt, { surface }), preview);
}
