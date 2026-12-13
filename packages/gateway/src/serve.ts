/**
 * Serving code shared by the preview and production gateways: manifest-only entry resolution,
 * per-file integrity checks and the bounded descriptor cache. Each gateway supplies only its own
 * host parsing, access control and `ServePolicy` (cache and robots headers).
 */
import { ArtifactStoreError, hasRuntimeDescriptor, RUNTIME_DIRECTORY, type AnyArtifactStore, type ArtifactDescriptor, type ArtifactEntry, type ArtifactFile } from "@manyforge/artifacts";
import { resolveEntry, type ServePath } from "./path";

/** The descriptor cache holds at most this many artifacts and this many manifest entries in total. */
export const CACHE_MAX_ARTIFACTS = 64;
export const CACHE_MAX_ENTRIES = 20_000;

export type LoadedArtifact = {
  readonly descriptor: ArtifactDescriptor;
  readonly entries: ReadonlyMap<string, ArtifactEntry>;
  /** Opens one manifest entry of this artifact in the store that produced the descriptor. */
  readonly open: (entry: ArtifactEntry) => Promise<ArtifactFile>;
  /** Drops this exact cache slot, and only if it is still the one cached for its key. */
  readonly evict: () => void;
};
type Slot = { promise: Promise<LoadedArtifact | undefined>; weight: number };

export type ServePolicy = {
  /** `Cache-Control` for 200 responses under `_astro/`. */
  readonly immutableCacheControl: string;
  /** `Cache-Control` for every other 200 response. */
  readonly revalidateCacheControl: string;
  /** Sent as `X-Robots-Tag` when set. */
  readonly robotsTag?: string;
};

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
export function bare(status: number, extra?: Record<string, string>): Response {
  return new Response(null, {
    status,
    headers: { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...extra },
  });
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === etag);
}

export type DescriptorCache = {
  readonly load: (projectId: string, digest: string) => Promise<LoadedArtifact | undefined>;
};

/** Per-gateway cache of verified descriptors keyed by (projectId, digest); misses are never cached. */
export function createDescriptorCache(artifacts: Pick<AnyArtifactStore, "lookup" | "open">): DescriptorCache {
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

  function load(projectId: string, digest: string): Promise<LoadedArtifact | undefined> {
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
          open: (entry) => artifacts.open(descriptor, entry),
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

  return { load };
}

/**
 * Object storage that cannot be reached, or whose object failed verification, is a 503 (retry later,
 * or an operator must look): the bytes are never served. `undefined` for any other error, which the
 * caller treats as an internal failure.
 */
export function storageFailureResponse(error: unknown): Response | undefined {
  if (error instanceof ArtifactStoreError && error.code === "blob-unavailable") return bare(503, { "Retry-After": "5" });
  if (error instanceof ArtifactStoreError && error.code === "blob-corrupt") return bare(503);
  return undefined;
}

/** A broken local store drops the cache slot and answers 500. */
function storeFailure(loaded: LoadedArtifact, error: unknown): Response {
  const unavailable = storageFailureResponse(error);
  if (unavailable !== undefined) return unavailable;
  loaded.evict();
  return bare(500);
}

/** `load`, with a storage outage or integrity failure turned into its 503 instead of an internal error. */
export async function loadOr503(
  load: DescriptorCache["load"],
  projectId: string,
  digest: string,
): Promise<LoadedArtifact | undefined | Response> {
  try {
    const loaded = await load(projectId, digest);
    // Fail closed on the manifest (the truth about what the artifact is): a dynamic artifact that reaches the static
    // path (hosting not wired, or a restored database that lost the artifact_runtimes row) must never have its server
    // code and files served as a static site. It will not recover by itself, so there is no Retry-After.
    if (loaded !== undefined && hasRuntimeDescriptor(loaded.descriptor.manifest)) return bare(503);
    return loaded;
  } catch (error) {
    const response = storageFailureResponse(error);
    if (response !== undefined) return response;
    throw error;
  }
}

async function serveEntry(
  loaded: LoadedArtifact,
  entry: ArtifactEntry,
  status: 200 | 404,
  request: Request,
  policy: ServePolicy,
): Promise<Response> {
  let file: ArtifactFile;
  try {
    file = await loaded.open(entry);
  } catch (error) {
    return storeFailure(loaded, error);
  }
  const etag = `"${entry.sha256}"`;
  const headers: Record<string, string> = {
    "Content-Type": contentType(entry.path),
    "X-Content-Type-Options": "nosniff",
  };
  if (policy.robotsTag !== undefined) headers["X-Robots-Tag"] = policy.robotsTag;
  if (status === 200) {
    headers["ETag"] = etag;
    headers["Cache-Control"] = entry.path.startsWith("_astro/")
      ? policy.immutableCacheControl
      : policy.revalidateCacheControl;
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
  let body: Blob;
  try {
    body = await file.body();
  } catch (error) {
    return storeFailure(loaded, error);
  }
  return new Response(body, { status, headers });
}

/**
 * Resolves `path` against the verified manifest only and serves the entry, else the manifest's
 * `404.html` with status 404, else an empty 404. Files on disk the manifest does not list are
 * never served. `/.manyforge/*` is the platform's directory inside an artifact (the runtime descriptor,
 * ADR 0012): it is an empty 404 for every artifact, static or dynamic, and not even the artifact's own
 * `404.html` stands in for it.
 */
export function serveArtifactPath(
  loaded: LoadedArtifact,
  path: ServePath,
  request: Request,
  policy: ServePolicy,
): Promise<Response> | Response {
  if (path.segments[0] === RUNTIME_DIRECTORY) return bare(404);
  const entry = resolveEntry(loaded.entries, path);
  if (entry) return serveEntry(loaded, entry, 200, request, policy);
  const notFound = loaded.entries.get("404.html");
  return notFound ? serveEntry(loaded, notFound, 404, request, policy) : bare(404);
}
