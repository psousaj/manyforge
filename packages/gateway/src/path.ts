import type { ArtifactEntry } from "@manyforge/artifacts";

const TARGET = /^https?:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?$/;
// Raw (still encoded) path: no controls, spaces, DEL or backslash; no encoded `/`, `\` or NUL.
const RAW_FORBIDDEN = /[\u0000- \u007f\\]|%(?:2f|5c|00)/i;
const DECODED_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f/\\]/;

export type RequestTarget = { authority: string; rawPath: string; rawQuery: string | undefined };

/**
 * Splits `request.url` without URL normalization, so dot segments and encodings are seen as
 * the client sent them (the WHATWG parser would silently collapse `/a/../b`).
 */
export function splitRequestTarget(url: string): RequestTarget | undefined {
  const match = TARGET.exec(url);
  if (!match) return undefined;
  return { authority: match[1] as string, rawPath: match[2] || "/", rawQuery: match[3] };
}

export type ServePath = { readonly segments: readonly string[]; readonly trailingSlash: boolean };

/** Decodes the path exactly once and rejects anything that is not a plain relative path. */
export function parseServePath(rawPath: string): ServePath | undefined {
  if (!rawPath.startsWith("/") || RAW_FORBIDDEN.test(rawPath)) return undefined;
  if (rawPath === "/") return { segments: [], trailingSlash: true };
  const parts = rawPath.slice(1).split("/");
  const trailingSlash = parts[parts.length - 1] === "";
  if (trailingSlash) parts.pop();
  const segments: string[] = [];
  for (const raw of parts) {
    if (raw === "") return undefined; // empty segment (`//`)
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (decoded === "." || decoded === ".." || DECODED_FORBIDDEN.test(decoded) || !decoded.isWellFormed()) {
      return undefined;
    }
    segments.push(decoded);
  }
  return { segments, trailingSlash };
}

/** Maps a request path onto a manifest entry, or `undefined`. Never consults the filesystem. */
export function resolveEntry(entries: ReadonlyMap<string, ArtifactEntry>, path: ServePath): ArtifactEntry | undefined {
  const { segments, trailingSlash } = path;
  const rel = segments.join("/");
  let candidates: string[];
  if (segments.length === 0) candidates = ["index.html"];
  else if (trailingSlash) candidates = [`${rel}/index.html`];
  else {
    candidates = [rel];
    if (!(segments[segments.length - 1] as string).includes(".")) {
      candidates.push(`${rel}.html`, `${rel}/index.html`);
    }
  }
  for (const candidate of candidates) {
    const entry = entries.get(candidate);
    if (entry) return entry;
  }
  return undefined;
}
