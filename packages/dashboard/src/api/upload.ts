import { ApiError, baseHeaders, buildUrl, errorFromBody, parseRetryAfter, seg } from "./http";
import { type UploadedArtifact, uploadedArtifactSchema } from "./schemas";

/**
 * Browser side of `POST /v1/projects/:id/artifacts` (docs/api.md, "Artifact upload"):
 *
 *   u32 big-endian N | N bytes of manifest JSON | file bytes back to back
 *
 * Files follow in manifest order sorted by the UTF-8 bytes of `path`. The browser sets
 * `Content-Length` from the Blob, which is exactly `4 + N + sum(sizes)`, or the gzipped size when
 * that is above 64 MiB and the body is sent with `Content-Encoding: gzip`. The server re-validates
 * every path, size and hash; the checks here only fail early with a clear message.
 */
export const ARTIFACT_CONTENT_TYPE = "application/vnd.manyforge.artifact.v1";

/** The server's admission limits (`DEFAULT_ARTIFACT_LIMITS`). */
export const ARTIFACT_LIMITS = {
  maxEntries: 5_000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxPathBytes: 512,
  maxDynamicFileBytes: 128 * 1024 * 1024,
} as const;

export type ArtifactLimits = { maxEntries: number; maxTotalBytes: number; maxFileBytes: number; maxPathBytes: number; maxDynamicFileBytes?: number };

/** Framed bodies above this are gzipped: a proxy in front of the server may cap request bodies (Cloudflare: 100 MB). */
export const COMPRESS_ABOVE_BYTES = 64 * 1024 * 1024;

/** One file to upload: its path inside the artifact and its bytes. */
export type ArtifactInputFile = { readonly path: string; readonly blob: Blob };

export type ManifestEntry = { path: string; size: number; sha256: string };

export type PreparedArtifact = {
  readonly entries: readonly ManifestEntry[];
  readonly body: Blob;
  /** The size of `body`, as sent. */
  readonly contentLength: number;
  readonly contentEncoding?: "gzip";
  readonly totalBytes: number;
};

export class ArtifactPrepareError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ArtifactPrepareError";
    this.code = code;
  }
}

const encoder = new TextEncoder();

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/**
 * Validates one artifact path like the manifest parser does: relative, `/`-separated, NFC, no
 * empty, `.` or `..` segment, no backslash, no control character, bounded in UTF-8 bytes.
 * Returns an error code or `null`.
 */
export function artifactPathProblem(path: string, maxPathBytes: number): string | null {
  if (path.length === 0) return "empty-path";
  if (path !== path.normalize("NFC")) return "not-nfc";
  if (encoder.encode(path).length > maxPathBytes) return "path-too-long";
  if (path.startsWith("/")) return "absolute-path";
  if (path.includes("\\")) return "backslash";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return "control-character";
  for (const part of path.split("/")) {
    if (part === "" || part === "." || part === "..") return "invalid-segment";
  }
  return null;
}

/**
 * Turns the paths a directory picker reports (`dist/index.html`) into artifact paths
 * (`index.html`): when every file shares one top-level folder, that folder is removed.
 */
export function stripCommonRoot(paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const firsts = new Set(paths.map((p) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : null)));
  if (firsts.size !== 1 || firsts.has(null)) return [...paths];
  return paths.map((p) => p.slice(p.indexOf("/") + 1));
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hashes every file (one at a time, so memory is one file) and builds the upload body. */
export async function prepareArtifact(
  files: readonly ArtifactInputFile[],
  limits: ArtifactLimits = ARTIFACT_LIMITS,
  onHashed?: (done: number, total: number) => void,
): Promise<PreparedArtifact> {
  if (files.length === 0) throw new ArtifactPrepareError("empty", "nenhum arquivo selecionado");
  if (files.length > limits.maxEntries) throw new ArtifactPrepareError("too-many-entries", `mais de ${limits.maxEntries} arquivos`);

  const seen = new Set<string>();
  let totalBytes = 0;
  // Only an artifact with a runtime descriptor may hold one large program.
  const dynamic = files.some((file) => file.path === ".manyforge/runtime.json");
  const maxFileBytes = dynamic ? Math.max(limits.maxFileBytes, limits.maxDynamicFileBytes ?? 0) : limits.maxFileBytes;
  for (const file of files) {
    const problem = artifactPathProblem(file.path, limits.maxPathBytes);
    if (problem) throw new ArtifactPrepareError(problem, `caminho inválido (${problem}): ${file.path}`);
    if (seen.has(file.path)) throw new ArtifactPrepareError("duplicate-path", `caminho repetido: ${file.path}`);
    seen.add(file.path);
    if (file.blob.size > maxFileBytes) throw new ArtifactPrepareError("file-too-large", `arquivo grande demais: ${file.path}`);
    totalBytes += file.blob.size;
    if (totalBytes > limits.maxTotalBytes) throw new ArtifactPrepareError("total-too-large", "o artefato passa do limite total");
  }
  for (const path of seen) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      if (seen.has(path.slice(0, at))) throw new ArtifactPrepareError("path-conflict", `arquivo e pasta com o mesmo nome: ${path.slice(0, at)}`);
    }
  }

  const sorted = files
    .map((file) => ({ file, key: encoder.encode(file.path) }))
    .sort((a, b) => compareBytes(a.key, b.key))
    .map((x) => x.file);

  const entries: ManifestEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const file = sorted[i] as ArtifactInputFile;
    entries.push({ path: file.path, size: file.blob.size, sha256: await sha256Hex(file.blob) });
    onHashed?.(i + 1, sorted.length);
  }

  const json = encoder.encode(JSON.stringify({ version: 1, entries }));
  const head = new Uint8Array(4 + json.byteLength);
  new DataView(head.buffer).setUint32(0, json.byteLength, false);
  head.set(json, 4);
  const body = new Blob([head, ...sorted.map((f) => f.blob)], { type: ARTIFACT_CONTENT_TYPE });
  if (body.size <= COMPRESS_ABOVE_BYTES) return { entries, body, contentLength: body.size, totalBytes };
  const gzipped = await new Response(body.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  return { entries, body: gzipped, contentLength: gzipped.size, contentEncoding: "gzip", totalBytes };
}

export type UploadOptions = {
  readonly onProgress?: (loaded: number, total: number) => void;
  readonly signal?: AbortSignal;
  readonly onUnauthorized: () => void;
  /** Injected in tests. */
  readonly createXhr?: () => XMLHttpRequest;
};

/** Sends a prepared artifact with XHR, the only browser API that reports upload progress. */
export function uploadArtifact(projectId: string, artifact: PreparedArtifact, options: UploadOptions): Promise<UploadedArtifact> {
  const path = `/v1/projects/${seg(projectId)}/artifacts`;
  const url = buildUrl(path);
  return new Promise((resolve, reject) => {
    const xhr = options.createXhr?.() ?? new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.withCredentials = false; // same origin: the session cookie is sent anyway
    xhr.responseType = "text";
    for (const [name, value] of Object.entries(baseHeaders())) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader("Content-Type", ARTIFACT_CONTENT_TYPE);
    if (artifact.contentEncoding !== undefined) xhr.setRequestHeader("Content-Encoding", artifact.contentEncoding);
    xhr.upload.onprogress = (event) => options.onProgress?.(event.loaded, event.lengthComputable ? event.total : artifact.contentLength);

    const abort = () => xhr.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const done = () => options.signal?.removeEventListener("abort", abort);

    xhr.onerror = () => {
      done();
      reject(new ApiError({ status: 0, code: "network_error", message: "network error" }));
    };
    xhr.onabort = () => {
      done();
      reject(new ApiError({ status: 0, code: "aborted", message: "upload cancelled" }));
    };
    xhr.onload = () => {
      done();
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401) options.onUnauthorized();
        reject(errorFromBody(xhr.status, body, parseRetryAfter(xhr.getResponseHeader("Retry-After"))));
        return;
      }
      const parsed = uploadedArtifactSchema.safeParse(body);
      if (!parsed.success) {
        reject(new ApiError({ status: xhr.status, code: "invalid_response", message: "unexpected response shape" }));
        return;
      }
      resolve(parsed.data);
    };
    xhr.send(artifact.body);
  });
}
