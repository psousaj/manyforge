/**
 * Preview-serving core: `{previewId}.preview.<baseDomain>` -> one stored artifact's `serve/` files.
 *
 * Trust model and assumptions:
 * - Tenant data (artifact paths and bytes, request URLs) is untrusted; nothing is executed or
 *   interpreted. Only files named by the verified manifest are ever served; request paths are
 *   resolved against the manifest map, never by probing the filesystem.
 * - The preview id is an opaque 128-bit random label, stored only hashed, and is NOT a
 *   credential. Access needs an HMAC token (`?mf_token=`) or the host-only cookie minted from
 *   one. The secret is trusted configuration. Anything unauthenticated gets an empty 404,
 *   before the preview is even looked up, so unknown, expired, deleted and unauthorized
 *   previews are indistinguishable.
 * - The artifact store root is operator-private (see the store's trust model). Verified
 *   descriptors are cached per (projectId, digest) as immutable; each served file is
 *   additionally `lstat`ed (regular file, declared size) just before it is streamed, and a
 *   mismatch evicts the cache entry and fails with 500. A hostile local writer inside the
 *   store root is out of scope (TOCTOU between that check and the read).
 * - No TLS, listener, or Caddy here; the cookie is `Secure` and assumes TLS termination in front.
 * - Range requests are not implemented (full-body responses only).
 */
import type { ArtifactStore } from "@manyforge/artifacts";
import type { PreviewStore } from "@manyforge/storage";
import { assertSecret, signAccess, verifyAccess } from "./access";
import { assertManagementHostSeparate, normalizeBaseDomain, parsePreviewHost } from "./host";
import { parseServePath, splitRequestTarget } from "./path";
import { bare, createDescriptorCache, serveArtifactPath, type ServePolicy } from "./serve";

export { CACHE_MAX_ARTIFACTS, CACHE_MAX_ENTRIES } from "./serve";

export const TOKEN_PARAM = "mf_token";
export const COOKIE_NAME = "__Host-mf_preview";

export type PreviewGatewayOptions = {
  /** e.g. `example.com`; previews are served at `<id>.preview.example.com`. */
  readonly baseDomain: string;
  /** HMAC key for access tokens and cookies; at least 32 bytes, from trusted configuration. */
  readonly secret: Uint8Array;
  readonly previews: Pick<PreviewStore, "resolve">;
  readonly artifacts: Pick<ArtifactStore, "lookup">;
  /**
   * Host of the management interface, if the gateway's operator wants it checked: construction
   * throws if it equals the base domain, sits under it, or is an ancestor of the preview domain.
   */
  readonly managementHost?: string;
  /** Epoch-millisecond clock for token and cookie expiry; defaults to `Date.now`. */
  readonly now?: () => number;
};

export type PreviewGateway = { readonly fetch: (request: Request) => Promise<Response> };

const PREVIEW_POLICY: ServePolicy = {
  immutableCacheControl: "private, max-age=31536000, immutable",
  revalidateCacheControl: "private, no-cache",
  robotsTag: "noindex",
};

function cookieValues(header: string | null, name: string): string[] {
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim());
  }
  return values;
}

export function createPreviewGateway(options: PreviewGatewayOptions): PreviewGateway {
  const baseDomain = normalizeBaseDomain(options.baseDomain);
  const secret = assertSecret(options.secret);
  if (options.managementHost !== undefined) assertManagementHostSeparate(options.managementHost, baseDomain);
  const { previews, artifacts } = options;
  const now = options.now ?? Date.now;
  const { load } = createDescriptorCache(artifacts);

  async function handle(request: Request): Promise<Response> {
    const target = splitRequestTarget(request.url);
    const previewId = target && parsePreviewHost(target.authority, baseDomain);
    if (!target || !previewId) return bare(404);
    if (request.method !== "GET" && request.method !== "HEAD") return bare(405, { Allow: "GET, HEAD" });

    const nowMs = now();
    const queryParts = target.rawQuery === undefined ? [] : target.rawQuery.split("&");
    const tokens = queryParts.filter((part) => part.split("=", 1)[0] === TOKEN_PARAM);
    const tokenValue = tokens.length === 1 ? (tokens[0] as string).slice(TOKEN_PARAM.length + 1) : undefined;
    const tokenExpiry =
      tokenValue === undefined ? undefined : verifyAccess("token", secret, previewId, tokenValue, nowMs);
    const cookieOk = cookieValues(request.headers.get("cookie"), COOKIE_NAME).some(
      (value) => verifyAccess("cookie", secret, previewId, value, nowMs) !== undefined,
    );
    if (tokenExpiry === undefined && !cookieOk) return bare(404);

    const preview = previews.resolve(previewId);
    if (!preview) return bare(404);
    const path = parseServePath(target.rawPath);
    if (!path) return bare(400);

    if (tokenExpiry !== undefined) {
      // Exchange the token for a host-only cookie and strip it from the URL.
      // The cookie never outlives the token or the preview. An expired preview therefore has no
      // valid cookie either, and answers the same 404 as an unknown one.
      const cookieExpiry = Math.min(tokenExpiry, preview.expiresAt);
      if (cookieExpiry <= nowMs) return bare(404);
      const rest = queryParts.filter((part) => part.split("=", 1)[0] !== TOKEN_PARAM).join("&");
      if (/[\u0000- \u007f]/.test(rest)) return bare(400);
      const maxAge = Math.ceil((cookieExpiry - nowMs) / 1000);
      const cookie = signAccess("cookie", secret, previewId, cookieExpiry);
      return bare(303, {
        Location: rest ? `${target.rawPath}?${rest}` : target.rawPath,
        "Set-Cookie": `${COOKIE_NAME}=${cookie}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
        "Referrer-Policy": "no-referrer",
      });
    }

    const loaded = await load(preview.projectId, preview.digest);
    if (!loaded) return bare(404);
    return serveArtifactPath(loaded, path, request, PREVIEW_POLICY);
  }

  return {
    fetch: async (request) => {
      try {
        return await handle(request);
      } catch {
        return bare(500); // never leak internals or paths
      }
    },
  };
}
