/**
 * Management REST API (`/v1`), static-artifact-only mode (ADR 0007).
 *
 * Trust and security assumptions (read before changing anything):
 * - Every route except unknown paths authenticates a bearer token first (401), then authorizes
 *   the project: a project token reaches only its own project, an unknown project and a project
 *   the token is not scoped to are the same 404 (no existence oracle). Admin tokens may act on
 *   any existing project and are the only ones that may create projects.
 * - Auth is by header, never by cookie, so cross-site request forgery does not apply. Responses
 *   are `no-store`. There is no brute-force throttling here; the token space is 256 bits.
 * - Request bodies are untrusted: JSON is size-capped and strictly validated (unknown keys are
 *   rejected); artifact uploads are streamed, never buffered or unpacked, capped by a declared
 *   exact length, a deadline and bounded concurrency (see `upload.ts`).
 * - Error messages are fixed strings; nothing from a request is echoed back.
 * - There are no source-build, SSR or dynamic routes. The one source endpoint answers 501.
 */
import {
  ArtifactManifestError,
  ArtifactStoreError,
  parseArtifactManifest,
  type ArtifactLimits,
  type ArtifactStore,
} from "@manyforge/artifacts";
import { createPreviewAccessToken, projectSiteLabel } from "@manyforge/gateway";
import {
  MAX_HISTORY_LIMIT,
  MAX_PREVIEW_TTL_MS,
  type DeploymentStore,
  type PreviewStore,
  type ReleaseChangeError,
  type ReleaseChangeResult,
  type ReleaseStore,
  type Storage,
  type TokenScope,
  type TokenStore,
} from "@manyforge/storage";
import { Elysia } from "elysia";
import type { ServerMode } from "./config";
import { ApiError, errorResponse, json } from "./errors";
import {
  BoundedBodyReader,
  deadline,
  framedFiles,
  TrailingBytesError,
  UploadAbortedError,
  TruncatedBodyError,
  UploadTimeoutError,
} from "./upload";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, UPLOAD_HEADER_BYTES } from "./upload-format";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const JSON_BODY_LIMIT = 16 * 1024;
const JSON_BODY_TIMEOUT_MS = 10_000;

export type ManagementDeps = {
  /** `disabled` keeps serving and rollback/listing, and refuses new artifacts, previews and publishes. */
  readonly mode: ServerMode;
  readonly previewBaseDomain: string;
  readonly siteBaseDomain: string;
  readonly previewSecret: Uint8Array;
  readonly storage: Pick<Storage, "sqlite">;
  readonly projects: Pick<DeploymentStore, "createProject" | "projectExists">;
  readonly tokens: Pick<TokenStore, "authenticate" | "issueProjectToken">;
  readonly previews: Pick<PreviewStore, "create" | "deleteForProject">;
  readonly releases: Pick<ReleaseStore, "publish" | "rollback" | "current" | "history">;
  readonly artifacts: Pick<ArtifactStore, "commit" | "lookup">;
  /** Admission limits for uploads; must match what the artifact store was opened with or be stricter. */
  readonly limits: ArtifactLimits;
  readonly maxConcurrentUploadsPerProject: number;
  readonly maxConcurrentUploads: number;
  /** Whole-upload deadline, from first byte expected to commit. */
  readonly uploadTimeoutMs: number;
  readonly now: () => number;
  /** Receives unexpected (5xx) errors; never given request data. */
  readonly onInternalError: (error: unknown) => void;
};

/** Largest manifest JSON the server will buffer, derived from the entry and path limits. */
export function maxManifestBytes(limits: ArtifactLimits): number {
  return limits.maxEntries * (limits.maxPathBytes * 2 + 160) + 64;
}

/** Largest acceptable upload body for these limits; also the transport-level request cap. */
export function maxUploadBodyBytes(limits: ArtifactLimits): number {
  return UPLOAD_HEADER_BYTES + maxManifestBytes(limits) + limits.maxTotalBytes;
}

const iso = (ms: number) => new Date(ms).toISOString();

const notFound = () => new ApiError(404, "project_not_found", "project not found");

function mediaType(request: Request): string {
  return (request.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function parseBearer(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header === null) return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match?.[1];
}

async function readJsonObject(
  request: Request,
  allowed: readonly string[],
): Promise<Record<string, unknown>> {
  if (mediaType(request) !== "application/json") {
    throw new ApiError(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^[0-9]{1,16}$/.test(declared)) throw new ApiError(400, "invalid_request", "Content-Length is invalid");
    if (Number(declared) > JSON_BODY_LIMIT) throw new ApiError(413, "payload_too_large", "request body is too large");
  }
  if (!request.body) throw new ApiError(400, "invalid_request", "a JSON object body is required");
  const limit = deadline(JSON_BODY_TIMEOUT_MS);
  const reader = new BoundedBodyReader(request.body, limit.signal);
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.next(JSON_BODY_LIMIT + 1 - total);
      if (!chunk) break;
      total += chunk.byteLength;
      if (total > JSON_BODY_LIMIT) throw new ApiError(413, "payload_too_large", "request body is too large");
      parts.push(chunk);
    }
  } catch (error) {
    if (error instanceof UploadTimeoutError) throw new ApiError(408, "request_timeout", "request body timed out");
    throw error;
  } finally {
    limit.clear();
    await reader.cancel();
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
  } catch {
    throw new ApiError(400, "invalid_json", "request body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiError(400, "invalid_request", "request body must be a JSON object");
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new ApiError(400, "invalid_request", "request body has an unknown field");
  }
  return object;
}

function digestField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new ApiError(400, "invalid_request", `${key} must be 64 lowercase hex characters`);
  }
  return value;
}

/** Required key whose value is a digest or an explicit `null` ("nothing published yet"). */
function expectedField(body: Record<string, unknown>): string | null {
  if (!Object.hasOwn(body, "expectedCurrentDigest")) {
    throw new ApiError(400, "invalid_request", "expectedCurrentDigest is required (a digest or null)");
  }
  return body.expectedCurrentDigest === null ? null : digestField(body, "expectedCurrentDigest");
}

function releaseError(error: ReleaseChangeError): ApiError {
  switch (error.code) {
    case "project_not_found":
      return notFound();
    case "stale_current":
      return new ApiError(409, "stale_current", "the live release is not the expected one", {
        details: { current: error.current },
      });
    case "digest_not_publishable":
      return new ApiError(
        409,
        "digest_not_publishable",
        "the digest has no non-deleted preview in this project and was never published",
      );
    case "digest_not_published":
      return new ApiError(409, "digest_not_published", "the digest was never published for this project");
    case "digest_not_retained":
      return new ApiError(409, "digest_not_retained", "the digest is outside the rollback retention window");
  }
}

function uploadError(error: unknown, signal: AbortSignal): unknown {
  if (error instanceof ApiError) return error;
  if (error instanceof UploadAbortedError || signal.reason instanceof UploadAbortedError) {
    return new ApiError(400, "upload_aborted", "the client closed the request");
  }
  if (error instanceof UploadTimeoutError || (signal.aborted && !(error instanceof ArtifactStoreError))) {
    return new ApiError(408, "upload_timeout", "the upload did not finish before its deadline");
  }
  if (error instanceof TruncatedBodyError) {
    return new ApiError(400, "truncated_body", "the body ended before the declared content");
  }
  if (error instanceof TrailingBytesError) {
    return new ApiError(400, "trailing_bytes", "the body has bytes beyond the declared content");
  }
  if (error instanceof ArtifactManifestError) {
    const tooLarge = ["too-many-entries", "file-too-large", "total-too-large", "path-too-long"].includes(error.code);
    return tooLarge
      ? new ApiError(413, "artifact_too_large", "the artifact exceeds an admission limit", {
          details: { reason: error.code },
        })
      : new ApiError(422, "invalid_manifest", "the manifest is not valid", { details: { reason: error.code } });
  }
  if (error instanceof ArtifactStoreError) {
    if (error.code === "path-too-long") {
      return new ApiError(422, "invalid_manifest", "the manifest is not valid", { details: { reason: error.code } });
    }
    if (["size-mismatch", "digest-mismatch", "missing-file", "duplicate-file", "unexpected-file"].includes(error.code)) {
      return new ApiError(422, "artifact_invalid", "the uploaded files do not match the manifest", {
        details: { reason: error.code },
      });
    }
  }
  return error;
}

export function createManagementApp(deps: ManagementDeps) {
  const { projects, tokens, previews, releases, artifacts, limits } = deps;
  const manifestCap = maxManifestBytes(limits);
  const bodyCap = maxUploadBodyBytes(limits);
  const uploadsByProject = new Map<string, number>();
  let uploadsTotal = 0;

  function authenticate(request: Request): TokenScope {
    const secret = parseBearer(request);
    const scope = secret === undefined ? undefined : tokens.authenticate(secret);
    if (!scope) {
      throw new ApiError(401, "unauthorized", "a valid bearer token is required", {
        headers: { "WWW-Authenticate": 'Bearer realm="manyforge"' },
      });
    }
    return scope;
  }

  /** Authenticates, then confines the token to the project. Unknown and foreign are both 404. */
  function authorizeProject(request: Request, projectId: string): void {
    const scope = authenticate(request);
    if (!PROJECT_ID.test(projectId)) throw notFound();
    if (scope.kind === "project" && scope.projectId !== projectId) throw notFound();
    if (!projects.projectExists(projectId)) throw notFound();
  }

  function acquireUploadSlot(projectId: string): () => void {
    const mine = uploadsByProject.get(projectId) ?? 0;
    if (mine >= deps.maxConcurrentUploadsPerProject || uploadsTotal >= deps.maxConcurrentUploads) {
      throw new ApiError(429, "too_many_uploads", "too many uploads in progress; retry later", {
        headers: { "Retry-After": "5" },
      });
    }
    uploadsByProject.set(projectId, mine + 1);
    uploadsTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      uploadsTotal -= 1;
      const left = (uploadsByProject.get(projectId) ?? 1) - 1;
      if (left <= 0) uploadsByProject.delete(projectId);
      else uploadsByProject.set(projectId, left);
    };
  }

  /** Refuses operations that accept new artifacts or new publications while the mode is disabled. */
  function requireEnabled(): void {
    if (deps.mode === "disabled") {
      throw new ApiError(
        503,
        "static_mode_disabled",
        "static artifact-only mode is disabled; serving, rollback and listing remain available",
      );
    }
  }

  async function requireArtifact(projectId: string, digest: string): Promise<void> {
    if ((await artifacts.lookup(projectId, digest)) === undefined) {
      throw new ApiError(404, "artifact_not_found", "no such artifact in this project");
    }
  }

  const siteUrl = (projectId: string): string | null => {
    const label = projectSiteLabel(projectId);
    return label === undefined ? null : `https://${label}.${deps.siteBaseDomain}/`;
  };

  const releaseBody = (result: Extract<ReleaseChangeResult, { ok: true }>) => ({
    digest: result.release.digest,
    seq: result.release.seq,
    changed: result.changed,
    at: iso(result.release.at),
    siteUrl: siteUrl(result.release.projectId),
  });

  async function upload(request: Request, projectId: string): Promise<Response> {
    if (mediaType(request) !== ARTIFACT_UPLOAD_CONTENT_TYPE) {
      throw new ApiError(415, "unsupported_media_type", `Content-Type must be ${ARTIFACT_UPLOAD_CONTENT_TYPE}`);
    }
    const declared = request.headers.get("content-length");
    if (declared === null) throw new ApiError(411, "length_required", "Content-Length is required");
    const contentLength = /^[0-9]{1,16}$/.test(declared) ? Number(declared) : NaN;
    if (!Number.isSafeInteger(contentLength)) throw new ApiError(400, "invalid_request", "Content-Length is invalid");
    if (contentLength > bodyCap) throw new ApiError(413, "payload_too_large", "the upload exceeds the size limit");
    if (contentLength < UPLOAD_HEADER_BYTES + 1 || !request.body) {
      throw new ApiError(400, "invalid_upload", "the upload body is empty or too short");
    }

    // The deadline and reader exist before the slot is taken, and the slot is taken inside the
    // `try`, so every exit path below releases whatever was acquired.
    const limit = deadline(deps.uploadTimeoutMs);
    const { signal } = limit;
    const onClientAbort = () => limit.abort(new UploadAbortedError("the client closed the request"));
    let reader: BoundedBodyReader | undefined;
    let release: (() => void) | undefined;
    try {
      reader = new BoundedBodyReader(request.body, signal);
      if (request.signal.aborted) onClientAbort();
      else request.signal.addEventListener("abort", onClientAbort, { once: true });
      release = acquireUploadSlot(projectId);
      const body = reader;
      const header = await body.readExact(UPLOAD_HEADER_BYTES);
      const manifestLength = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0, false);
      if (manifestLength < 1 || manifestLength > manifestCap) {
        throw new ApiError(400, "invalid_upload", "the manifest length is out of range");
      }
      if (UPLOAD_HEADER_BYTES + manifestLength > contentLength) {
        throw new ApiError(400, "length_mismatch", "Content-Length does not match the declared content");
      }
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await body.readExact(manifestLength)));
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof TypeError) {
          throw new ApiError(400, "invalid_json", "the manifest is not valid JSON");
        }
        throw error;
      }
      const manifest = parseArtifactManifest(raw, limits);
      if (contentLength !== UPLOAD_HEADER_BYTES + manifestLength + manifest.totalBytes) {
        throw new ApiError(400, "length_mismatch", "Content-Length does not match the declared content");
      }
      const result = await artifacts.commit({
        projectId,
        manifest: raw,
        files: framedFiles(body, manifest.entries),
        signal,
      });
      return json(result.created ? 201 : 200, {
        digest: result.artifact.digest,
        created: result.created,
        fileCount: manifest.entries.length,
        totalBytes: manifest.totalBytes,
      });
    } catch (error) {
      throw uploadError(error, signal);
    } finally {
      request.signal.removeEventListener("abort", onClientAbort);
      limit.clear();
      release?.();
      await reader?.cancel();
    }
  }

  return new Elysia()
    .onError(({ code, error }) => {
      if (error instanceof ApiError) return errorResponse(error);
      if (code === "NOT_FOUND") return errorResponse(new ApiError(404, "not_found", "no such route"));
      if (code === "PARSE" || code === "VALIDATION" || code === "INVALID_COOKIE_SIGNATURE") {
        return errorResponse(new ApiError(400, "invalid_request", "the request is malformed"));
      }
      deps.onInternalError(error);
      return errorResponse(new ApiError(500, "internal_error", "internal error"));
    })

    .post(
      "/v1/projects",
      ({ request }) => {
        if (authenticate(request).kind !== "admin") {
          throw new ApiError(403, "forbidden", "an admin token is required");
        }
        // Project and token are created together or not at all.
        const created = deps.storage.sqlite
          .transaction(() => {
            const project = projects.createProject({ at: iso(deps.now()) });
            const issued = tokens.issueProjectToken(project.id);
            if (!issued.ok) throw new Error("project vanished inside its own transaction");
            return { id: project.id, token: issued.secret, createdAt: project.createdAt };
          })
          .immediate();
        return json(201, { ...created, siteUrl: siteUrl(created.id) });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/artifacts",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        requireEnabled();
        return upload(request, params.id);
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/previews",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        requireEnabled();
        const body = await readJsonObject(request, ["digest", "ttlSeconds"]);
        const digest = digestField(body, "digest");
        const ttl = body.ttlSeconds;
        if (
          typeof ttl !== "number" ||
          !Number.isSafeInteger(ttl) ||
          ttl < 1 ||
          ttl * 1000 > MAX_PREVIEW_TTL_MS
        ) {
          throw new ApiError(400, "invalid_request", "ttlSeconds must be an integer from 1 to 604800");
        }
        await requireArtifact(params.id, digest);
        const created = previews.create({ projectId: params.id, digest, ttlMs: ttl * 1000 });
        if (!created.ok) throw notFound();
        const url = `https://${created.previewId}.preview.${deps.previewBaseDomain}/`;
        const token = createPreviewAccessToken({
          secret: deps.previewSecret,
          previewId: created.previewId,
          expiresAt: created.expiresAt,
        });
        return json(201, {
          previewId: created.previewId,
          digest,
          url,
          accessUrl: `${url}?mf_token=${token}`,
          expiresAt: iso(created.expiresAt),
        });
      },
      { parse: "none" },
    )

    .delete(
      "/v1/projects/:id/previews/:previewId",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        // Matches the project and ignores expiry, so an expired preview can still be revoked.
        if (!previews.deleteForProject(params.id, params.previewId)) {
          throw new ApiError(404, "preview_not_found", "preview not found");
        }
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/publish",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        requireEnabled();
        const body = await readJsonObject(request, ["digest", "expectedCurrentDigest"]);
        const digest = digestField(body, "digest");
        const expectedCurrentDigest = expectedField(body);
        await requireArtifact(params.id, digest);
        const result = releases.publish({ projectId: params.id, digest, expectedCurrentDigest });
        if (!result.ok) throw releaseError(result.error);
        return json(200, releaseBody(result));
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/rollback",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const body = await readJsonObject(request, ["toDigest", "expectedCurrentDigest"]);
        const toDigest = digestField(body, "toDigest");
        const expectedCurrentDigest = expectedField(body);
        await requireArtifact(params.id, toDigest);
        const result = releases.rollback({ projectId: params.id, toDigest, expectedCurrentDigest });
        if (!result.ok) throw releaseError(result.error);
        return json(200, releaseBody(result));
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/releases",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const query = new URL(request.url).searchParams;
        const intParam = (name: string, min: number, max: number): number | undefined => {
          const raw = query.get(name);
          if (raw === null) return undefined;
          const value = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
          if (!(value >= min && value <= max)) {
            throw new ApiError(400, "invalid_request", `${name} must be an integer from ${min} to ${max}`);
          }
          return value;
        };
        const limit = intParam("limit", 1, MAX_HISTORY_LIMIT);
        const beforeSeq = intParam("beforeSeq", 1, 2_000_000_000);
        const current = releases.current(params.id);
        const history = releases.history(params.id, {
          ...(limit !== undefined ? { limit } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        });
        return json(200, {
          current: current ? { digest: current.digest, seq: current.seq, at: iso(current.at) } : null,
          siteUrl: siteUrl(params.id),
          history: history.map((entry) => ({
            seq: entry.seq,
            digest: entry.digest,
            action: entry.action,
            at: iso(entry.at),
            previousDigest: entry.previousDigest,
          })),
        });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/sources",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        throw new ApiError(
          501,
          "unsupported_in_static_mode",
          "source builds are not available in static artifact-only mode; upload a compiled artifact",
        );
      },
      { parse: "none" },
    );
}
