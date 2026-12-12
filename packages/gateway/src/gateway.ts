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
import { lstat } from "node:fs/promises";
import type { ArtifactDescriptor, ArtifactEntry, ArtifactStore } from "@manyforge/artifacts";
import type { PreviewStore } from "@manyforge/storage";
import { assertSecret, signAccess, verifyAccess } from "./access";
import { assertManagementHostSeparate, normalizeBaseDomain, parsePreviewHost } from "./host";
import { parseServePath, resolveEntry, splitRequestTarget } from "./path";

export const TOKEN_PARAM = "mf_token";
export const COOKIE_NAME = "__Host-mf_preview";
/** The descriptor cache holds at most this many artifacts and this many manifest entries in total. */
export const CACHE_MAX_ARTIFACTS = 64;
export const CACHE_MAX_ENTRIES = 20_000;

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

type Loaded = {
  readonly descriptor: ArtifactDescriptor;
  readonly entries: ReadonlyMap<string, ArtifactEntry>;
  /** Drops this exact cache slot, and only if it is still the one cached for its key. */
  readonly evict: () => void;
};
type Slot = { promise: Promise<Loaded | undefined>; weight: number };

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  pdf: "application/pdf",
  wasm: "application/wasm",
};

function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(CONTENT_TYPES, extension) ? (CONTENT_TYPES[extension] as string) : "application/octet-stream";
}

/** Body-less response with no detail about why. */
function bare(status: number, extra?: Record<string, string>): Response {
  return new Response(null, {
    status,
    headers: { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...extra },
  });
}

function cookieValues(header: string | null, name: string): string[] {
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim());
  }
  return values;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === etag);
}

export function createPreviewGateway(options: PreviewGatewayOptions): PreviewGateway {
  const baseDomain = normalizeBaseDomain(options.baseDomain);
  const secret = assertSecret(options.secret);
  if (options.managementHost !== undefined) assertManagementHostSeparate(options.managementHost, baseDomain);
  const { previews, artifacts } = options;
  const now = options.now ?? Date.now;
  const cache = new Map<string, Slot>();

  function evictIfCurrent(key: string, slot: Slot): void {
    if (cache.get(key) === slot) cache.delete(key);
  }

  /** Oldest-first eviction until both the artifact count and total manifest entries fit. */
  function enforceCacheBounds(): void {
    for (;;) {
      let weight = 0;
      for (const slot of cache.values()) weight += slot.weight;
      if (cache.size <= CACHE_MAX_ARTIFACTS && weight <= CACHE_MAX_ENTRIES) return;
      cache.delete(cache.keys().next().value as string);
    }
  }

  function load(projectId: string, digest: string): Promise<Loaded | undefined> {
    const key = `${projectId}/${digest}`;
    const cached = cache.get(key);
    if (cached) return cached.promise;
    const slot: Slot = { promise: undefined as never, weight: 0 };
    slot.promise = artifacts.lookup(projectId, digest).then(
      (descriptor) => {
        if (!descriptor) {
          evictIfCurrent(key, slot); // do not pin a miss
          return undefined;
        }
        slot.weight = descriptor.manifest.entries.length;
        enforceCacheBounds();
        return {
          descriptor,
          entries: new Map(descriptor.manifest.entries.map((entry) => [entry.path, entry])),
          evict: () => evictIfCurrent(key, slot),
        };
      },
      (error: unknown) => {
        evictIfCurrent(key, slot);
        throw error;
      },
    );
    cache.set(key, slot);
    enforceCacheBounds();
    return slot.promise;
  }

  async function serveEntry(
    loaded: Loaded,
    entry: ArtifactEntry,
    status: 200 | 404,
    request: Request,
  ): Promise<Response> {
    const { descriptor } = loaded;
    const file = `${descriptor.serveDirectory}/${entry.path}`;
    const stat = await lstat(file).catch(() => undefined);
    if (!stat?.isFile() || stat.size !== entry.size) {
      loaded.evict();
      return bare(500);
    }
    const etag = `"${entry.sha256}"`;
    const headers: Record<string, string> = {
      "Content-Type": contentType(entry.path),
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    };
    if (status === 200) {
      headers["ETag"] = etag;
      headers["Cache-Control"] = entry.path.startsWith("_astro/")
        ? "private, max-age=31536000, immutable"
        : "private, no-cache";
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        const { "Content-Type": _omitted, ...notModified } = headers;
        return new Response(null, { status: 304, headers: notModified });
      }
    } else {
      headers["Cache-Control"] = "no-store";
    }
    if (request.method === "HEAD") {
      return new Response(null, { status, headers: { ...headers, "Content-Length": String(entry.size) } });
    }
    return new Response(Bun.file(file), { status, headers });
  }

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
    const entry = resolveEntry(loaded.entries, path);
    if (entry) return serveEntry(loaded, entry, 200, request);
    const notFound = loaded.entries.get("404.html");
    return notFound ? serveEntry(loaded, notFound, 404, request) : bare(404);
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
