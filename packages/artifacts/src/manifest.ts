/**
 * Internal, versioned manifest of a pre-built static artifact (compiled Astro output).
 *
 * This module is pure: no filesystem, network, archive or process access. Every input is
 * untrusted tenant-controlled data. A manifest produced here is only a *claim* about file
 * contents; nothing is trusted until a future I/O layer has verified real bytes against it
 * (see `verifyArtifactContent`).
 *
 * Trust model: manifests are expected to be parsed JSON (plain data) and `limits` are
 * trusted caller configuration. Field reads avoid invoking getters and reject non-plain
 * objects as defense in depth, but there is no claim of safety against arbitrary live JS
 * values such as Proxies with side-effecting traps.
 *
 * Path compatibility is an assumption of this internal format, not a public specification:
 * entries are relative, `/`-separated, Unicode NFC, UTF-8 encoded, with no empty/`.`/`..`
 * segments, no control characters, no `\`, and no `%XX` sequences (so a later URL layer can
 * never be tricked by double-decoding). Input is never URI-decoded here. Case-colliding
 * names (`A.png` vs `a.png`) are allowed because the serving stack is case-sensitive.
 */
import { createHash } from "node:crypto";

export const ARTIFACT_MANIFEST_VERSION = 1;

/** Per-segment cap matching common filesystem NAME_MAX. */
const MAX_SEGMENT_BYTES = 255;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PERCENT_ENCODING = /%[0-9A-Fa-f]{2}/;
// C0 controls (incl. NUL, LF), DEL, and C1 controls.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const HEADER = "manyforge-artifact-manifest\nv1\n";

export type ArtifactManifestErrorCode =
  | "invalid-limits"
  | "invalid-shape"
  | "unsupported-version"
  | "empty-manifest"
  | "too-many-entries"
  | "invalid-path"
  | "path-too-long"
  | "duplicate-path"
  | "path-conflict"
  | "invalid-size"
  | "file-too-large"
  | "total-too-large"
  | "invalid-digest";

/** Messages never echo untrusted values; `index` locates the offending entry. */
export class ArtifactManifestError extends Error {
  readonly code: ArtifactManifestErrorCode;
  readonly index: number | undefined;
  constructor(code: ArtifactManifestErrorCode, message: string, index?: number) {
    super(index === undefined ? message : `${message} (entry ${index})`);
    this.name = "ArtifactManifestError";
    this.code = code;
    this.index = index;
  }
}

/** The manifest path that makes an artifact dynamic (ADR 0012). */
export const RUNTIME_DESCRIPTOR_PATH = ".manyforge/runtime.json";

/** Caller-supplied bounds, all positive safe integers. */
export interface ArtifactLimits {
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  /** Maximum UTF-8 byte length of one whole path. */
  readonly maxPathBytes: number;
  /**
   * Per-file limit of an artifact that carries a runtime descriptor, when higher than `maxFileBytes`: a compiled
   * server is one large file (a Bun binary is about 104 MiB). A static artifact keeps `maxFileBytes`.
   */
  readonly maxDynamicFileBytes?: number;
}

/** Admission limits for uploaded artifacts (tighter than the store's persisted-format bounds). */
export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = Object.freeze({
  maxEntries: 5_000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxPathBytes: 512,
  maxDynamicFileBytes: 128 * 1024 * 1024, // the whole-artifact cap of a dynamic artifact
});

export interface ArtifactEntry {
  readonly path: string;
  readonly size: number;
  /** Lowercase hex SHA-256 of the file bytes. */
  readonly sha256: string;
}

export interface ArtifactManifest {
  readonly version: typeof ARTIFACT_MANIFEST_VERSION;
  /** Sorted by UTF-8 byte order of `path`. */
  readonly entries: readonly ArtifactEntry[];
  readonly totalBytes: number;
  /** Lowercase hex SHA-256 over the canonical serialization; identity of the artifact. */
  readonly digest: string;
}

function fail(code: ArtifactManifestErrorCode, message: string, index?: number): never {
  throw new ArtifactManifestError(code, message, index);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function checkLimits(limits: ArtifactLimits): void {
  if (
    typeof limits !== "object" ||
    limits === null ||
    !isPositiveSafeInteger(limits.maxEntries) ||
    !isPositiveSafeInteger(limits.maxTotalBytes) ||
    !isPositiveSafeInteger(limits.maxFileBytes) ||
    !isPositiveSafeInteger(limits.maxPathBytes) ||
    (limits.maxDynamicFileBytes !== undefined && !isPositiveSafeInteger(limits.maxDynamicFileBytes))
  ) {
    fail("invalid-limits", "limits must be positive safe integers");
  }
}

/**
 * Reads exactly the expected own, enumerable data properties of a plain object/array
 * without invoking getters, so hostile objects cannot run code or smuggle extra fields.
 */
function readExactRecord(
  value: unknown,
  keys: readonly string[],
  what: string,
  index?: number,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("invalid-shape", `${what} must be a plain object`, index);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail("invalid-shape", `${what} must be a plain object`, index);
  }
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length) fail("invalid-shape", `${what} has unexpected fields`, index);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !("value" in desc) || !desc.enumerable) {
      fail("invalid-shape", `${what} has missing or non-data fields`, index);
    }
    out[key] = desc.value;
  }
  return out;
}

const encoder = new TextEncoder();

interface PreparedPath {
  readonly path: string;
  readonly bytes: Uint8Array;
}

function preparePath(value: unknown, limits: ArtifactLimits, index: number | undefined): PreparedPath {
  if (typeof value !== "string" || value.length === 0) {
    fail("invalid-path", "path must be a non-empty string", index);
  }
  // UTF-8 length is never smaller than UTF-16 length, so this bounds work before encoding.
  if (value.length > limits.maxPathBytes) fail("path-too-long", "path exceeds limit", index);
  if (
    !value.isWellFormed() ||
    value.normalize("NFC") !== value ||
    value.includes("\\") ||
    CONTROL_CHARS.test(value) ||
    PERCENT_ENCODING.test(value) ||
    value.startsWith("/") ||
    value.endsWith("/")
  ) {
    fail("invalid-path", "path is not a canonical relative POSIX path", index);
  }
  const bytes = encoder.encode(value);
  if (bytes.length > limits.maxPathBytes) fail("path-too-long", "path exceeds limit", index);
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      fail("invalid-path", "path has empty, dot or traversal segment", index);
    }
    if (encoder.encode(segment).length > MAX_SEGMENT_BYTES) {
      fail("path-too-long", "path segment exceeds limit", index);
    }
  }
  return { path: value, bytes };
}

/**
 * Public wrapper around the manifest's path rules, for callers that see paths one at a time (for
 * example a streaming upload). It applies exactly the checks `parseArtifactManifest` applies to each
 * entry's path and returns the path unchanged. Throws `ArtifactManifestError`.
 */
export function validateArtifactPath(path: unknown, limits: ArtifactLimits): string {
  checkLimits(limits);
  return preparePath(path, limits, undefined).path;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function serializeEntry(entry: ArtifactEntry): string {
  // sha256 has fixed width and size is digits-only, so the line is unambiguous; paths
  // cannot contain newlines (control characters are rejected).
  return `${entry.sha256} ${entry.size} ${entry.path}\n`;
}

/**
 * Validates an untrusted manifest (expected to be parsed JSON) and returns a deeply frozen,
 * canonicalized manifest with a deterministic digest. Throws `ArtifactManifestError`.
 */
export function parseArtifactManifest(input: unknown, limits: ArtifactLimits): ArtifactManifest {
  checkLimits(limits);
  const root = readExactRecord(input, ["version", "entries"], "manifest");
  if (root.version !== ARTIFACT_MANIFEST_VERSION) {
    fail("unsupported-version", "unsupported manifest version");
  }
  const raw = root.entries;
  if (!Array.isArray(raw)) fail("invalid-shape", "entries must be an array");
  if (raw.length === 0) fail("empty-manifest", "manifest has no entries");
  if (raw.length > limits.maxEntries) fail("too-many-entries", "too many entries");

  const prepared: { path: PreparedPath; entry: ArtifactEntry }[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (let i = 0; i < raw.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(raw, i);
    if (!desc || !("value" in desc)) fail("invalid-shape", "entries must be dense data", i);
    const fields = readExactRecord(desc.value, ["path", "size", "sha256"], "entry", i);
    const path = preparePath(fields.path, limits, i);
    const size = fields.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      fail("invalid-size", "size must be a non-negative safe integer", i);
    }
    if (size > Math.max(limits.maxFileBytes, limits.maxDynamicFileBytes ?? 0)) fail("file-too-large", "file exceeds limit", i);
    if (size > limits.maxTotalBytes - totalBytes) {
      fail("total-too-large", "total size exceeds limit", i);
    }
    totalBytes += size;
    const sha256 = fields.sha256;
    if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
      fail("invalid-digest", "sha256 must be 64 lowercase hex characters", i);
    }
    if (seen.has(path.path)) fail("duplicate-path", "duplicate path", i);
    seen.add(path.path);
    prepared.push({ path, entry: Object.freeze({ path: path.path, size, sha256 }) });
  }

  // Only known now that every path has been read: the higher per-file limit is for dynamic artifacts alone.
  if (!seen.has(RUNTIME_DESCRIPTOR_PATH)) {
    const big = prepared.findIndex((p) => p.entry.size > limits.maxFileBytes);
    if (big !== -1) fail("file-too-large", "file exceeds limit", big);
  }

  // A path may not be both a file and a directory prefix of another file.
  for (let i = 0; i < prepared.length; i++) {
    const p = (prepared[i] as (typeof prepared)[number]).path.path;
    for (let at = p.indexOf("/"); at !== -1; at = p.indexOf("/", at + 1)) {
      if (seen.has(p.slice(0, at))) fail("path-conflict", "file/directory path conflict", i);
    }
  }

  prepared.sort((a, b) => compareBytes(a.path.bytes, b.path.bytes));
  const entries = Object.freeze(prepared.map((p) => p.entry));

  const hash = createHash("sha256");
  hash.update(HEADER);
  for (const entry of entries) hash.update(serializeEntry(entry));
  return Object.freeze({
    version: ARTIFACT_MANIFEST_VERSION,
    entries,
    totalBytes,
    digest: hash.digest("hex"),
  });
}

export type ArtifactVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "size-mismatch" | "digest-mismatch" | "invalid-chunk" };

// Intrinsic %TypedArray%.prototype accessors, captured once, so chunk objects cannot lie
// about their length or type through own or inherited property overrides.
const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength")?.get as (
  this: unknown,
) => number;
const intrinsicTag = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)?.get as (
  this: unknown,
) => string | undefined;

/**
 * Streams file bytes against a manifest entry in constant memory. The expected size and
 * digest are snapshotted before the first pull, so mutation of `entry` while the (possibly
 * async) source is being read cannot change the outcome. Chunk lengths come from the
 * intrinsic typed-array accessor, and the stream stops as soon as more bytes than declared
 * arrive, without pulling another chunk. Performs no I/O itself; the caller supplies chunks.
 */
export async function verifyArtifactContent(
  entry: ArtifactEntry,
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): Promise<ArtifactVerification> {
  const expectedSize = entry.size;
  const expectedSha256 = entry.sha256;
  const hash = createHash("sha256");
  let received = 0;
  for await (const chunk of chunks) {
    if (intrinsicTag.call(chunk) !== "Uint8Array") return { ok: false, reason: "invalid-chunk" };
    received += intrinsicByteLength.call(chunk);
    if (received > expectedSize) return { ok: false, reason: "size-mismatch" };
    hash.update(chunk);
  }
  if (received !== expectedSize) return { ok: false, reason: "size-mismatch" };
  return hash.digest("hex") === expectedSha256 ? { ok: true } : { ok: false, reason: "digest-mismatch" };
}
