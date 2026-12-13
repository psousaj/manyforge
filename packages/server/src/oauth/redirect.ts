/** Redirect URI policy for dynamically registered clients. */

const MAX_LENGTH = 2048;
// Control characters, whitespace and backslash: never legitimate, and each one is a parser-differential trick.
const FORBIDDEN = /[\u0000- \u007f-\u009f\\]/;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.[0-9]{1,3}){3}$/.test(hostname);
}

export type RedirectUriCheck = { readonly ok: true; readonly origin: string } | { readonly ok: false };

/**
 * Accepts `https://` URIs and `http://` loopback URIs (`127.x.x.x`, `[::1]`, `localhost`, RFC 8252).
 * Custom schemes, `javascript:`/`data:`, userinfo and fragments are refused. The URI is later matched
 * byte for byte against the authorization request's `redirect_uri` (loopback ports included).
 * `origin` is what the consent page's `form-action` allows.
 */
export function checkRedirectUri(value: unknown): RedirectUriCheck {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_LENGTH || FORBIDDEN.test(value)) return { ok: false };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false };
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "" || value.includes("#") || url.hostname === "") return { ok: false };
  if (url.protocol === "https:") return { ok: true, origin: url.origin };
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return { ok: true, origin: url.origin };
  return { ok: false };
}

/** The redirect URI with extra query parameters appended (existing ones are kept). */
export function withParams(redirectUri: string, params: Readonly<Record<string, string | undefined>>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.toString();
}
