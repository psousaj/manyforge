import { createHash } from "node:crypto";
import { parseArtifactManifest, type ArtifactLimits, type ArtifactManifest } from "./manifest";

/**
 * Wire format of `POST /v1/projects/:id/artifacts` (single bounded streaming request, no archive):
 *
 *   u32 big-endian N | N bytes of manifest JSON | file bytes, back to back
 *
 * The manifest is `{"version":1,"entries":[{"path","size","sha256"}...]}`. File bytes follow in
 * manifest order sorted by UTF-8 byte order of `path` (the canonical order the artifact store
 * computes), each file exactly `size` bytes. The request must carry `Content-Length` equal to
 * `4 + N + sum(sizes)`, so the server knows the exact body size before it reads a byte.
 *
 * This module is the single definition shared by the server (which decodes) and the SDK (which
 * streams); it performs no I/O.
 */
export const ARTIFACT_UPLOAD_CONTENT_TYPE = "application/vnd.manyforge.artifact.v1";
export const UPLOAD_HEADER_BYTES = 4;

const GENEROUS: ArtifactLimits = {
  maxEntries: 10_000,
  maxTotalBytes: Number.MAX_SAFE_INTEGER,
  maxFileBytes: Number.MAX_SAFE_INTEGER,
  maxPathBytes: 1024,
};

export type EncodedUpload = {
  /** Artifact identity; equals the digest the server returns on commit. */
  readonly digest: string;
  readonly body: Uint8Array;
  /** Send as the `Content-Length` header. */
  readonly contentLength: number;
};

/** The `u32 N | manifest JSON` prefix of an upload body, and the exact total body length. */
export function encodeUploadHead(manifest: ArtifactManifest): { readonly head: Uint8Array; readonly contentLength: number } {
  const json = new TextEncoder().encode(JSON.stringify({ version: manifest.version, entries: manifest.entries }));
  const head = new Uint8Array(UPLOAD_HEADER_BYTES + json.byteLength);
  new DataView(head.buffer).setUint32(0, json.byteLength, false);
  head.set(json, UPLOAD_HEADER_BYTES);
  return { head, contentLength: head.byteLength + manifest.totalBytes };
}

/** Builds the upload body for an in-memory file set (path -> bytes or text). */
export function encodeArtifactUpload(files: Readonly<Record<string, string | Uint8Array>>): EncodedUpload {
  const encoder = new TextEncoder();
  const bytes = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(files)) {
    bytes.set(path, typeof content === "string" ? encoder.encode(content) : content);
  }
  const entries = [...bytes].map(([path, data]) => ({
    path,
    size: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
  }));
  const manifest = parseArtifactManifest({ version: 1, entries }, GENEROUS);
  const { head, contentLength } = encodeUploadHead(manifest);
  const body = new Uint8Array(contentLength);
  body.set(head, 0);
  let offset = head.byteLength;
  for (const entry of manifest.entries) {
    const data = bytes.get(entry.path) as Uint8Array;
    body.set(data, offset);
    offset += data.byteLength;
  }
  return { digest: manifest.digest, body, contentLength: body.byteLength };
}
