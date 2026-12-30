/**
 * Management REST API (`/v1`), static-artifact-only mode (ADR 0007).
 *
 * Trust and security assumptions (read before changing anything):
 * - Every route except unknown paths authenticates a credential first (401), then authorizes
 *   the project: a project token reaches only its own project, an unknown project and a project
 *   the token is not scoped to are the same 404 (no existence oracle). Admin tokens may act on
 *   any existing project and are the only ones that may create projects.
 * - Auth is by `Authorization: Bearer` header, with ONE exception: the operator dashboard's session
 *   cookie (`dashboard-session.ts`). A request that carries no `Authorization` header at all but a
 *   live `__Host-mf_dash` cookie is authenticated as the operator, i.e. as an admin API token
 *   (`credential` below is the single place; no route knows about cookies, so there is no privileged
 *   bypass and every authorization rule is the one an `mfk_` admin token meets, including the
 *   operator-only routes). Because a cookie is sent by the browser on its own, that path is guarded
 *   against cross-site request forgery: `deps.dashboardSession.authenticate` accepts the cookie only
 *   when `Origin` is `https://<management host>` (or `Sec-Fetch-Site: same-origin`) AND the header
 *   `X-ManyForge-Dashboard: 1` is present, for every method including GET; otherwise the cookie is
 *   ignored and the request is the 401 an anonymous one gets. A request with an `Authorization`
 *   header never consults the cookie: bearer authentication is exactly what it always was, and
 *   for it CSRF does not apply. Responses are `no-store`. There is no brute-force throttling here;
 *   the token space is 256 bits (the cookie's login has its own, shared with OAuth).
 * - Request bodies are untrusted: JSON is size-capped and strictly validated (unknown keys are
 *   rejected); artifact uploads are streamed, never buffered or unpacked, capped by a declared
 *   exact length, a deadline and bounded concurrency (see `upload.ts`).
 * - Error messages are fixed strings; nothing from a request is echoed back.
 * - There are no source-build, SSR or dynamic routes. The one source endpoint answers 501.
 * - The `/auth` routes configure ManyForge Auth (ADR 0008). They are authorized like every other
 *   project route, are not blocked by `MANYFORGE_MODE=disabled` (that switch is about artifacts and
 *   publications), accept a provider's client secret write-only and never return, log or echo it:
 *   it is sealed with the provider-specific AAD before it reaches SQLite, and every response and
 *   error shows fixed codes only.
 */
import {
  ArtifactManifestError,
  ArtifactStoreError,
  RuntimeDescriptorError,
  guardRuntimeDescriptor,
  hasRuntimeDescriptor,
  parseArtifactManifest,
  type ArtifactLimits,
  type AnyArtifactStore,
  type RuntimeDescriptor,
} from "@manyforge/artifacts";
import {
  providerSecretColumn,
  type AuthCrypto,
  type AuthProvisioner,
  type ProvisionError,
} from "@manyforge/auth-service";
import { previewHostname, projectSiteLabel, projectSiteLabels, type HostLayout } from "@manyforge/gateway";
import type { EgressChangedBy } from "@manyforge/hosting";
import {
  AUTH_PROVIDERS,
  MAX_HISTORY_LIMIT,
  MAX_PREVIEW_TTL_MS,
  EnvError,
  ENV_SCOPES,
  isPreviewId,
  isProjectGroup,
  SiteSlugError,
  normalizeProjectName,
  type AppDatabaseRow,
  type AppDatabaseScope,
  type ArtifactRuntimeStore,
  type AuthProvider,
  type EnvScope,
  type EnvSetEntry,
  type EnvView,
  type ProjectAppDatabaseStore,
  type ProjectEnvStore,
  type DeploymentStore,
  type OAuthStore,
  type ProjectAuthStore,
  type PreviewStore,
  type ReleaseChangeError,
  type ReleaseChangeResult,
  type ReleaseStore,
  type Storage,
  type TokenScope,
  type TokenStore,
} from "@manyforge/storage";
import {
  DEFAULT_TOTAL_QUOTA_BYTES,
  QUOTA_WARN_RATIO,
  ROLE_CONNECTION_LIMIT,
  appDatabaseRedactedUrl,
  checkProvisionCapacity,
} from "@manyforge/app-database";
import type { AppDatabaseProvisioner, AppDatabaseProvisionError, AppDatabaseProvisionResult } from "@manyforge/app-database";
import { Elysia } from "elysia";
import type { ServerMode } from "./config";
import { listClientViews } from "./oauth/views";
import { ApiError, errorResponse, json } from "./errors";
import {
  LOG_TAIL_DEFAULT,
  LOG_TAIL_MAX,
  boundLogLines,
  capacityError,
  envIncomplete,
  groupUsage,
  logLineView,
  parseLogTarget,
  previewInstanceState,
  raceRollout,
  rolloutFailure,
  rolloutView,
  runtimeUnavailable,
  tooManyPreviews,
  type HostingBackend,
  type PreviewInstanceState,
} from "./hosting-api";
import { gunzipBody } from "./gzip-body";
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
import type { DomainService } from "./domains/service";
import type { InternalCredentialKind } from "./internal-credentials";
import { deleteProject, type ProjectDeletionDeps, type ProjectDeletionOutcome } from "./project-deletion";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ROLLOUT_ID = /^rol_[A-Za-z0-9_-]{1,36}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const JSON_BODY_LIMIT = 16 * 1024;
/** 64 values of up to 32 KiB each, plus JSON overhead and some escaping. Only the env route reads this much JSON. */
/** The batch routes take 1 to this many items, and each item is at most this many characters (a host name is at most 253). */
const MAX_BATCH_ITEMS = 50;
const MAX_BATCH_ITEM_LENGTH = 256;
const ENV_BODY_LIMIT = 2_500_000;
const JSON_BODY_TIMEOUT_MS = 10_000;
/** Printable ASCII without spaces: what real OAuth client ids and secrets are made of. */
const OAUTH_CLIENT_ID = /^[\x21-\x7e]{1,256}$/;
const OAUTH_CLIENT_SECRET = /^[\x21-\x7e]{1,512}$/;
/** How long `PUT /auth {enabled: true}` waits for provisioning before answering 504 (it keeps running). */
export const DEFAULT_AUTH_PROVISION_TIMEOUT_MS = 30_000;

/** What the management API needs of ManyForge Auth. Absent when auth is not configured on this server. */
export type AuthAdmin = {
  readonly store: Pick<ProjectAuthStore, "get" | "setEnabled" | "upsertProvider" | "removeProvider" | "listProviders" | "deleteForProject">;
  readonly provisioner: Pick<AuthProvisioner, "ensureProvisioned" | "destroy">;
  readonly crypto: Pick<AuthCrypto, "seal" | "keyVersion">;
  /** PostgreSQL capacity gate for requests that would enable or provision Auth. */
  readonly capacityState?: () => "pending" | "ok" | "insufficient";
  /** Ends the project's running Better Auth instance (best effort, not awaited by the route). */
  readonly retire?: (projectId: string) => Promise<void>;
  /** Defaults to {@link DEFAULT_AUTH_PROVISION_TIMEOUT_MS}. */
  readonly provisionTimeoutMs?: number;
};

/** The management API's side of per-project app databases (ADR 0014). Absent when the feature is not configured. */
export type AppDatabaseAdmin = {
  readonly store: Pick<ProjectAppDatabaseStore, "get" | "totals" | "setQuota">;
  readonly provisioner: Pick<AppDatabaseProvisioner, "ensureProvisioned" | "reserve" | "drop" | "defaultQuotaBytes" | "gate">;
  readonly setQuota: (projectId: string, scope: AppDatabaseScope, quotaBytes: number) => Promise<AppDatabaseRow | undefined>;
  /** Applies the most recently reserved quota under PostgreSQL's per-scope lock. This is also the only way a quota suspension is lifted. */
  readonly applyQuota?: (projectId: string, scope: AppDatabaseScope) => Promise<AppDatabaseRow | undefined>;
  readonly diskCapacity?: () => { readonly freeBytes: number; readonly floorBytes: number };
  /** Live capacity-watch state; allocations fail closed unless PostgreSQL's budget is verified. */
  readonly capacityState?: () => "pending" | "ok" | "insufficient";
  /** The environment variable a workload receives, and the name the env API refuses while a database exists. */
  readonly envName: "DATABASE_URL";
  /** Defaults to {@link DEFAULT_APP_DATABASE_PROVISION_TIMEOUT_MS}. */
  readonly provisionTimeoutMs?: number;
};

/** How long `DELETE /v1/projects/:id` waits for the deletion before answering 504 (it keeps running; repeating the request resumes it). */
export const DEFAULT_PROJECT_DELETION_TIMEOUT_MS = 45_000;

/** How long `POST /v1/projects/:id/database` waits for provisioning before answering 504 (the run continues). */
export const DEFAULT_APP_DATABASE_PROVISION_TIMEOUT_MS = 30_000;

export type ManagementDeps = {
  /** ManyForge Auth configuration routes answer `503 auth_unavailable` without it. */
  readonly auth?: AuthAdmin | undefined;
  /** Per-project app databases answer `503 app_database_unavailable` without it. */
  readonly appDatabase?: AppDatabaseAdmin | undefined;
  /** `disabled` keeps serving and rollback/listing, and refuses new artifacts, previews and publishes. */
  readonly mode: ServerMode;
  /** Host layout the preview URLs follow; defaults to `nested`. Site URLs are the same in both. */
  readonly hostLayout?: HostLayout;
  readonly previewBaseDomain: string;
  readonly siteBaseDomain: string;
  readonly previewSecret: Uint8Array;
  readonly storage: Pick<Storage, "sqlite">;
  readonly projects: Pick<
    DeploymentStore,
    | "createProject"
    | "projectExists"
    | "projectLifecycle"
    | "beginProjectDeletion"
    | "completeProjectDeletion"
    | "setProjectGroup"
    | "projectGroup"
    | "groupedProjects"
    | "setProjectName"
    | "projectName"
    | "listProjects"
    | "getProject"
    | "setSiteSlug"
    | "siteHosts"
  >;
  readonly tokens: Pick<TokenStore, "authenticate" | "issueProjectToken" | "revokeForProject">;
  readonly previews: Pick<PreviewStore, "create" | "deleteForProject" | "deleteForProjectGeneration" | "resolve" | "generationForProject" | "createAccessCode" | "revokeAccessCodes" | "retireAllForProject" | "listForProject">;
  readonly releases: Pick<ReleaseStore, "publish" | "rollback" | "current" | "history">;
  readonly artifacts: Pick<AnyArtifactStore, "commit" | "lookup">;
  /** The validated runtime descriptors of dynamic artifacts (ADR 0012), recorded when an artifact is accepted. */
  readonly runtimes: Pick<ArtifactRuntimeStore, "record" | "get">;
  /**
   * The supervisor and its stores (ADR 0012). Without it nothing can run: a dynamic artifact cannot be previewed or
   * published (`503 runtime_unavailable`) and the runtime routes answer the same.
   */
  readonly hosting?: HostingBackend | undefined;
  /** Per-project environment values (ADR 0012). The `/env` routes answer `503 env_unavailable` without it. */
  readonly env?: Pick<ProjectEnvStore, "view" | "update" | "deleteAllForProject"> | undefined;
  /** Customer-owned domains (issue #15). The `/domains` routes answer `503 domains_unavailable` without it. */
  readonly domains?: Pick<DomainService, "add" | "verify" | "update" | "remove" | "removeAll" | "list" | "get" | "primaryOrigin"> | undefined;
  /**
   * Removes a project's artifacts where the store keeps them per project (the filesystem store). Absent for object storage, which
   * shares content-addressed blobs between projects and keeps them; see `project-deletion.ts`.
   */
  readonly removeArtifacts?: ((projectId: string) => Promise<void>) | undefined;
  /** Test seam for `deleteProject`: see `ProjectDeletionDeps.afterStep`. */
  readonly projectDeletionAfterStep?: ProjectDeletionDeps["afterStep"];
  /** How long `DELETE /v1/projects/:id` waits before answering 504 (the deletion keeps running). Defaults to {@link DEFAULT_PROJECT_DELETION_TIMEOUT_MS}. */
  readonly projectDeletionTimeoutMs?: number;
  /**
   * The operator dashboard's session cookie as a credential (see the trust model above). Absent when the dashboard is not configured
   * (no operator password): then a cookie is never looked at.
   */
  readonly dashboardSession?: { readonly authenticate: (request: Request) => boolean } | undefined;
  /** What the `/mcp` caller behind an in-process `mfi_` credential presented (operator log only). */
  readonly internalCredentialKind?: (secret: string) => InternalCredentialKind | undefined;
  /** Clears the OAuth login lockout (operator route `POST /v1/oauth/unlock`); records it in the audit log. */
  readonly unlockLogin: () => void;
  /** OAuth clients and grants for the operator routes (`/v1/oauth/...`). */
  readonly oauth: Pick<OAuthStore, "listClients" | "listActiveGrants" | "getClient" | "getGrant" | "revokeClient" | "revokeGrant" | "revokeGrantsForProject">;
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

/** Most projects one `GET /v1/projects` page returns, and how many it returns without `limit`. */
export const MAX_PROJECT_LIST_LIMIT = 200;
export const DEFAULT_PROJECT_LIST_LIMIT = 100;
/** Most previews `GET /v1/projects/:id/previews` returns, and how many it returns without `limit`. */
export const MAX_PREVIEW_LIST_LIMIT = 200;
export const DEFAULT_PREVIEW_LIST_LIMIT = 100;

/** An optional integer query parameter in `[min, max]`; absent is `undefined`, anything else outside is the fixed 400. */
function queryInt(query: URLSearchParams, name: string, min: number, max: number): number | undefined {
  const raw = query.get(name);
  if (raw === null) return undefined;
  const value = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) throw new ApiError(400, "invalid_request", `${name} must be an integer from ${min} to ${max}`);
  return value;
}

const encodeProjectCursor = (project: { readonly createdAt: string; readonly id: string }): string =>
  Buffer.from(JSON.stringify([project.createdAt, project.id]), "utf8").toString("base64url");

/** The keyset cursor `encodeProjectCursor` made; anything else (not ours, tampered, oversized) is the fixed 400. */
function parseProjectCursor(cursor: string): { readonly createdAt: string; readonly id: string } {
  const invalid = () => new ApiError(400, "invalid_request", "cursor is not one this server returned");
  if (cursor.length > 200 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || typeof value[1] !== "string") throw invalid();
  if (value[0].length > 40 || !PROJECT_ID.test(value[1])) throw invalid();
  return { createdAt: value[0], id: value[1] };
}

const iso = (ms: number) => new Date(ms).toISOString();

const notFound = () => new ApiError(404, "project_not_found", "project not found");

const confirmationRequired = () =>
  new ApiError(400, "confirmation_required", 'deleting a project requires a JSON body {"confirm": "<the project id>"} naming this project');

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
  limitBytes: number = JSON_BODY_LIMIT,
): Promise<Record<string, unknown>> {
  if (mediaType(request) !== "application/json") {
    throw new ApiError(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^[0-9]{1,16}$/.test(declared)) throw new ApiError(400, "invalid_request", "Content-Length is invalid");
    if (Number(declared) > limitBytes) throw new ApiError(413, "payload_too_large", "request body is too large");
  }
  if (!request.body) throw new ApiError(400, "invalid_request", "a JSON object body is required");
  const limit = deadline(JSON_BODY_TIMEOUT_MS);
  const reader = new BoundedBodyReader(request.body, limit.signal);
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.next(limitBytes + 1 - total);
      if (!chunk) break;
      total += chunk.byteLength;
      if (total > limitBytes) throw new ApiError(413, "payload_too_large", "request body is too large");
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

/**
 * A project group label from a request body: a lowercase slug of 1 to 40 characters (`PROJECT_GROUP`). `null` clears it. Absent is
 * `undefined` unless `required`, which is a 400. Anything else, including a string of the wrong shape, is the same fixed 400.
 */
function groupField(body: Record<string, unknown>, required: boolean): string | null | undefined {
  if (!Object.hasOwn(body, "group")) {
    if (required) throw new ApiError(400, "invalid_request", "group is required: a lowercase slug, or null to clear it");
    return undefined;
  }
  const value = body.group;
  if (value === null) return null;
  if (!isProjectGroup(value)) {
    throw new ApiError(400, "invalid_request", "group must be null or a lowercase slug of 1 to 40 letters, digits and hyphens, not starting or ending with a hyphen");
  }
  return value;
}

/**
 * A project name from a request body: 1 to 64 characters after trimming, no control, format or separator character
 * (`normalizeProjectName`). `null` clears it. Absent is `undefined`. Anything else is the same fixed 400.
 */
function nameField(body: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(body, "name")) return undefined;
  const value = body.name;
  if (value === null) return null;
  const name = normalizeProjectName(value);
  if (name === undefined) {
    throw new ApiError(400, "invalid_request", "name must be null or 1 to 64 characters without control characters");
  }
  return name;
}

/**
 * A site slug from a request body: a string for the store to validate (lowercased, shape and reserved names: 422 `site_slug_invalid` or
 * `site_slug_reserved`) or `null` to clear it. Absent is `undefined`. Anything that is not a string or null is a 400.
 */
function slugField(body: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(body, "slug")) return undefined;
  const value = body.slug;
  if (value === null || typeof value === "string") return value;
  throw new ApiError(400, "invalid_request", "slug must be null or a string");
}

/** Optional boolean flag: absent means false; anything but a JSON boolean is a 400 (never coerced). */
function optionalFlag(body: Record<string, unknown>, key: string): boolean {
  if (!Object.hasOwn(body, key)) return false;
  const value = body[key];
  if (typeof value !== "boolean") throw new ApiError(400, "invalid_request", `${key} must be a boolean`);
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

/**
 * The scopes of a view as the API reports them: `names`, and `variables` with each variable's `secret` flag and, only when it is not
 * secret, its value. A secret value, its length or a fingerprint are never reported. A managed name (the app database's `DATABASE_URL`)
 * is listed in `variables` as secret, after the stored ones.
 */
function envScopes(view: EnvView, managed: Partial<Record<EnvScope, readonly string[]>> = {}) {
  return ENV_SCOPES.map((scope) => ({
    scope,
    revision: view[scope].revision,
    updatedAt: view[scope].updatedAt === null ? null : iso(view[scope].updatedAt),
    names: [...view[scope].names],
    variables: [
      ...view[scope].variables.map((v) => (v.secret ? { name: v.name, secret: true } : { name: v.name, secret: false, value: v.value as string })),
      ...(managed[scope] ?? []).filter((name) => !view[scope].names.includes(name)).map((name) => ({ name, secret: true })),
    ],
    ...(managed[scope] !== undefined && (managed[scope] as readonly string[]).length > 0 ? { managed: [...(managed[scope] as readonly string[])] } : {}),
  }));
}

const isEnvScope = (value: unknown): value is EnvScope => ENV_SCOPES.some((scope) => scope === value);
const isRevisionNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const invalidEnvBody = (message: string) => new ApiError(400, "invalid_request", message);

/** Parses and validates the PATCH body. Messages are fixed; nothing the client wrote is echoed. */
function parseEnvChange(body: Record<string, unknown>): {
  readonly requested: "preview" | "production" | "both";
  readonly scopes: readonly EnvScope[];
  readonly set: Record<string, EnvSetEntry>;
  readonly unset: string[];
  readonly secret: string[];
  readonly expectedRevision: Partial<Record<EnvScope, number>> | undefined;
  readonly apply: boolean | undefined;
} {
  const requested = body.scope;
  if (requested !== "preview" && requested !== "production" && requested !== "both") {
    throw invalidEnvBody("scope must be preview, production or both");
  }
  const scopes: readonly EnvScope[] = requested === "both" ? ENV_SCOPES : [requested];

  const rawSet = body.set ?? {};
  if (typeof rawSet !== "object" || rawSet === null || Array.isArray(rawSet)) throw invalidEnvBody("set must be an object of names to text values");
  const set: Record<string, EnvSetEntry> = Object.create(null) as Record<string, EnvSetEntry>;
  for (const [name, value] of Object.entries(rawSet)) {
    if (typeof value === "string") {
      set[name] = value;
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidEnvBody("every value in set must be text or an object with value and secret");
    const entry = value as Record<string, unknown>;
    if (Object.keys(entry).some((key) => key !== "value" && key !== "secret")) throw invalidEnvBody("a set entry object has only value and secret");
    if (typeof entry.value !== "string") throw invalidEnvBody("the value of a set entry must be text");
    if (typeof entry.secret !== "boolean") throw invalidEnvBody("the secret of a set entry must be a boolean");
    set[name] = { value: entry.value, secret: entry.secret };
  }

  // `secret` marks existing variables secret without a value. There is deliberately no way to make a variable non-secret from here:
  // that needs the new value (`set` with secret false), because the server never reveals an old secret value.
  const rawSecret = body.secret ?? {};
  if (typeof rawSecret !== "object" || rawSecret === null || Array.isArray(rawSecret)) throw invalidEnvBody("secret must be an object of names to true");
  const secret: string[] = [];
  for (const [name, flag] of Object.entries(rawSecret)) {
    if (flag !== true) throw invalidEnvBody("secret can only mark variables secret (true); to make one non-secret, set it with its value and secret false");
    secret.push(name);
  }

  const rawUnset = body.unset ?? [];
  if (!Array.isArray(rawUnset) || rawUnset.some((name) => typeof name !== "string")) throw invalidEnvBody("unset must be a list of names");
  const unset = rawUnset as string[];

  let expectedRevision: Partial<Record<EnvScope, number>> | undefined;
  if (body.expectedRevision !== undefined) {
    const expected = body.expectedRevision;
    if (requested === "both") {
      if (typeof expected !== "object" || expected === null || Array.isArray(expected)) {
        throw invalidEnvBody("for scope both, expectedRevision must be an object with preview and/or production");
      }
      expectedRevision = {};
      for (const [scope, revision] of Object.entries(expected)) {
        if (!isEnvScope(scope) || !isRevisionNumber(revision)) {
          throw invalidEnvBody("expectedRevision must map preview and/or production to a revision number");
        }
        expectedRevision[scope] = revision;
      }
    } else {
      if (!isRevisionNumber(expected)) throw invalidEnvBody("expectedRevision must be a revision number (0 for never set)");
      expectedRevision = { [requested]: expected };
    }
  }
  if (body.apply !== undefined && typeof body.apply !== "boolean") throw invalidEnvBody("apply must be a boolean");
  return { requested, scopes, set, unset, secret, expectedRevision, apply: body.apply as boolean | undefined };
}

/** Fixed reason codes only: nothing from PostgreSQL or the request. */
function provisionError(error: ProvisionError): ApiError {
  switch (error.code) {
    case "invalid_project_id":
    case "project_not_found":
      return notFound();
    case "auth_disabled":
      return new ApiError(409, "auth_conflict", "auth was disabled by a concurrent request");
    case "provisioning_failed":
      return new ApiError(502, "auth_provisioning_failed", "auth provisioning failed", {
        details: { reason: error.reason },
      });
    case "admin_role_unsafe":
    case "postgres_unsupported":
      return new ApiError(502, "auth_provisioning_failed", "auth provisioning failed", {
        details: { reason: error.code },
      });
  }
}

const TIMED_OUT = Symbol("timed out");

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The work keeps running after a timeout (provisioning is single-flight and idempotent); its
  // late outcome must not become an unhandled rejection.
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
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
  if (error instanceof RuntimeDescriptorError) {
    // The field path and a fixed reason code only: nothing the tenant wrote comes back.
    if (error.reason === "dynamic-artifact-too-large") {
      return new ApiError(413, "artifact_too_large", "the artifact exceeds an admission limit", {
        details: { reason: error.reason },
      });
    }
    return new ApiError(422, "runtime_descriptor_invalid", "the runtime descriptor is not valid", {
      details: { field: error.field, reason: error.reason },
    });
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

/** What an upload answers about a dynamic artifact's runtime; `null` for a static artifact. */
export type RuntimeSummary = {
  readonly kind: RuntimeDescriptor["kind"];
  readonly runtime: string;
  readonly entry: string;
  readonly healthPath: string;
  readonly env: { readonly required: readonly string[]; readonly optional: readonly string[] };
};

function runtimeSummary(descriptor: RuntimeDescriptor | undefined): RuntimeSummary | null {
  if (descriptor === undefined) return null;
  return {
    kind: descriptor.kind,
    runtime: descriptor.runtime,
    entry: descriptor.entry,
    healthPath: descriptor.health.path,
    env: { required: [...descriptor.env.required], optional: [...descriptor.env.optional] },
  };
}

export function createManagementApp(deps: ManagementDeps) {
  const { projects, tokens, previews, releases, artifacts, limits, runtimes } = deps;
  const manifestCap = maxManifestBytes(limits);
  const bodyCap = maxUploadBodyBytes(limits);
  const uploadsByProject = new Map<string, number>();
  let uploadsTotal = 0;
  /** The latest enable run per project, so a disable can wait for a first enable that has no row yet. */
  const provisioning = new Map<string, Promise<unknown>>();
  /** Serializes only the short, SQLite-backed global quota reservation; it is never held over PostgreSQL I/O. */
  let appDatabaseCapacityQueue: Promise<unknown> = Promise.resolve();
  const appDatabaseProjectQueues = new Map<string, Promise<unknown>>();
  const appDatabaseCreates = new Map<string, Promise<AppDatabaseProvisionResult>>();
  /** One deletion run per project at a time: a repeated or concurrent DELETE shares it. */
  const projectDeletions = new Map<string, Promise<ProjectDeletionOutcome>>();

  function withAppDatabaseCapacityLock<T>(work: () => Promise<T>): Promise<T> {
    const run = appDatabaseCapacityQueue.then(work, work);
    appDatabaseCapacityQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function withAppDatabaseProjectLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = appDatabaseProjectQueues.get(projectId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    appDatabaseProjectQueues.set(projectId, settled);
    void settled.finally(() => {
      if (appDatabaseProjectQueues.get(projectId) === settled) appDatabaseProjectQueues.delete(projectId);
    });
    return run;
  }

  function createAppDatabaseWithinCapacity(admin: AppDatabaseAdmin, projectId: string): Promise<AppDatabaseProvisionResult> {
    const existing = appDatabaseCreates.get(projectId);
    if (existing !== undefined) return existing;
    const run = withAppDatabaseProjectLock(projectId, async () => {
      await withAppDatabaseCapacityLock(async () => {
        if (deps.env !== undefined) {
          const view = deps.env.view(projectId);
          for (const scope of ENV_SCOPES) {
            if (view[scope].names.includes(admin.envName)) {
              throw new ApiError(409, "env_name_conflict", `${admin.envName} is already set in the environment; unset it before creating a database`);
            }
          }
        }
        const totals = admin.store.totals();
        const existing = admin.store.get(projectId, "production");
        const missing = existing === undefined || existing.deletedAt !== null;
        if (missing && admin.capacityState?.() !== "ok") {
          throw new ApiError(409, "app_database_capacity", "PostgreSQL connection capacity has not been verified", {
            details: { reason: "postgres_connections" },
          });
        }
        let disk: { readonly freeBytes: number; readonly floorBytes: number } | undefined;
        try {
          disk = admin.diskCapacity?.();
        } catch {
          throw new ApiError(409, "app_database_capacity", "the PostgreSQL data-volume free space cannot be measured", {
            details: { reason: "disk_unavailable" },
          });
        }
        const refusal =
          !missing
            ? undefined
            : checkProvisionCapacity({
                currentQuotaBytes: totals.quotaBytes,
                newQuotaBytes: admin.provisioner.defaultQuotaBytes,
                currentSizeBytes: totals.sizeBytes,
                ...(disk !== undefined ? { freeDiskBytes: disk.freeBytes, freeDiskFloorBytes: disk.floorBytes } : {}),
              });
        if (refusal !== undefined) {
          throw new ApiError(409, "app_database_capacity", "the database quota budget is exhausted; an operator can raise the total", {
            details: { reason: refusal },
          });
        }
        if (!admin.provisioner.reserve(projectId)) throw notFound();
      });
      // The SQLite rows reserve quota before releasing the global queue. PostgreSQL calls are serialized only per project.
      return admin.provisioner.ensureProvisioned(projectId, "production");
    });
    appDatabaseCreates.set(projectId, run);
    run.then(
      () => appDatabaseCreates.delete(projectId),
      () => appDatabaseCreates.delete(projectId),
    );
    return run;
  }

  /** Maps the env store's typed failures to fixed API errors: no value and no name from the request. */
  function envFailure(error: unknown): unknown {
    if (!(error instanceof EnvError)) return error;
    switch (error.code) {
      case "revision_conflict":
        return new ApiError(409, "env_revision_conflict", "the environment changed since the expected revision", {
          details: { scope: error.details?.scope ?? "", current: error.details?.current ?? 0 },
        });
      case "too_many_variables":
        return new ApiError(422, "env_limit_exceeded", "a scope holds at most 64 variables", {
          details: { scope: error.details?.scope ?? "" },
        });
      case "invalid_name":
      case "invalid_value":
        return new ApiError(422, "invalid_env", "a variable name or value is not valid", {
          details: { reason: error.details?.reason ?? "invalid" },
        });
      case "invalid_change":
        return new ApiError(400, "invalid_request", error.message);
      case "project_not_found":
        return notFound();
      case "revision_not_found":
      case "unreadable":
        // The stored values cannot be read with the configured key (lost or changed key, tampering): the
        // operator must know, the client only sees that the environment is unavailable.
        deps.onInternalError(error);
        return new ApiError(503, "env_unavailable", "stored environment values cannot be read with the configured key");
    }
  }

  function domainsAdmin(): NonNullable<ManagementDeps["domains"]> {
    if (deps.domains === undefined) {
      throw new ApiError(503, "domains_unavailable", "custom domains are not configured on this server");
    }
    return deps.domains;
  }

  /** A hostname taken from the path: anything that cannot be a stored name is the usual 404, without being looked up. */
  function domainParam(value: string): string {
    if (value.length > 253 || !/^[A-Za-z0-9.-]+$/.test(value)) throw new ApiError(404, "domain_not_found", "no such domain in this project");
    return value;
  }

  function envStore(): NonNullable<ManagementDeps["env"]> {
    if (deps.env === undefined) {
      throw new ApiError(503, "env_unavailable", "environment values are not configured on this server");
    }
    return deps.env;
  }

  function appDatabaseAdmin(): AppDatabaseAdmin {
    if (deps.appDatabase === undefined) {
      throw new ApiError(503, "app_database_unavailable", "per-project app databases are not configured on this server");
    }
    return deps.appDatabase;
  }

  /** The names the platform manages (the app database's `DATABASE_URL`) per scope, for `list_env` and `GET /env`: previews and production both get it. */
  function managedEnvNames(projectId: string): Partial<Record<EnvScope, readonly string[]>> {
    const admin = deps.appDatabase;
    if (admin === undefined) return {};
    const row = admin.store.get(projectId, "production");
    if (row === undefined || row.deletedAt !== null) return {};
    const result: Partial<Record<EnvScope, readonly string[]>> = {};
    for (const scope of ENV_SCOPES) result[scope] = [admin.envName];
    return result;
  }

  /** The project's app database as the API reports it: fixed fields and a redacted URL, never a password. */
  function databaseScopeView(admin: AppDatabaseAdmin, row: AppDatabaseRow) {
    return {
      name: row.dbName,
      state: row.state,
      url: appDatabaseRedactedUrl({
        address: admin.provisioner.gate.address,
        port: admin.provisioner.gate.port,
        names: { database: row.dbName, role: row.roleName },
      }),
      sizeBytes: row.sizeBytes,
      measurementStale: row.sizeCheckedAt === null || (deps.now ?? Date.now)() - row.sizeCheckedAt > 10 * 60_000,
      quotaBytes: row.quotaBytes,
      quotaWarning: row.sizeBytes !== null && row.sizeBytes >= row.quotaBytes * QUOTA_WARN_RATIO,
      connectionLimit: ROLE_CONNECTION_LIMIT,
      envName: admin.envName,
    };
  }

  /** The project's database under `production` (previews use it too), or `null` when it has none. */
  function databaseView(admin: AppDatabaseAdmin, projectId: string) {
    const row = admin.store.get(projectId, "production");
    return { production: row !== undefined && row.deletedAt === null ? databaseScopeView(admin, row) : null };
  }

  /** Fixed reason codes only: nothing from PostgreSQL or the request. */
  function appDatabaseProvisionError(error: AppDatabaseProvisionError): ApiError {
    switch (error.code) {
      case "invalid_project_id":
      case "project_not_found":
        return notFound();
      case "suspended":
      case "capacity_unavailable":
        return new ApiError(409, "app_database_capacity", error.code === "suspended"
          ? "the database is suspended over its quota; an operator can raise the quota"
          : "PostgreSQL capacity has not been verified; retry after the capacity check",
        {
          details: { reason: error.code === "suspended" ? "suspended" : "postgres_connections" },
        });
      case "lock_timeout":
      case "busy":
        return new ApiError(503, "app_database_busy", "another provisioning run is in progress for this database; retry", {
          headers: { "Retry-After": "5" },
        });
      case "admin_role_unsafe":
      case "postgres_unsupported":
        return new ApiError(502, "app_database_provisioning_failed", "app database provisioning failed", {
          details: { reason: error.code },
        });
      case "provisioning_failed":
        return new ApiError(502, "app_database_provisioning_failed", "app database provisioning failed", {
          details: { reason: error.reason },
        });
    }
  }

  function startProjectDeletion(projectId: string): Promise<ProjectDeletionOutcome> {
    const appDatabase = deps.appDatabase;
    const auth = deps.auth;
    const run = deleteProject(
      {
        projects,
        tokens,
        oauth: deps.oauth,
        previews,
        retireRuntime: deps.hosting === undefined ? undefined : (id) => deps.hosting!.supervisor.retireProject(id),
        removeDomains: deps.domains === undefined ? undefined : (id) => deps.domains!.removeAll(id),
        appDatabase:
          appDatabase === undefined
            ? undefined
            : { store: appDatabase.store, drop: (id) => withAppDatabaseProjectLock(id, () => appDatabase.provisioner.drop(id)) },
        auth:
          auth === undefined
            ? undefined
            : {
                store: auth.store,
                destroy: (id) => auth.provisioner.destroy(id),
                ...(auth.retire !== undefined ? { retire: auth.retire } : {}),
              },
        env: deps.env,
        removeArtifacts: deps.removeArtifacts,
        afterStep: deps.projectDeletionAfterStep,
        onError: (_step, error) => deps.onInternalError(error),
      },
      projectId,
    );
    projectDeletions.set(projectId, run);
    const clear = () => {
      if (projectDeletions.get(projectId) === run) projectDeletions.delete(projectId);
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * Who is calling: the scope of the credential and whether it is the operator's. THE place credentials are read. An `Authorization`
   * header decides alone (a bearer token, an `mfk_` one being the operator's); only a request with no such header at all may be
   * authenticated by the dashboard cookie, and then as the operator (an admin scope), if `dashboardSession` accepts it.
   */
  function credential(request: Request): { readonly scope: TokenScope; readonly operator: boolean } {
    const secret = parseBearer(request);
    if (secret !== undefined) {
      const scope = tokens.authenticate(secret);
      if (scope) return { scope, operator: secret.startsWith("mfk_") && scope.kind === "admin" };
    } else if (request.headers.get("authorization") === null && deps.dashboardSession?.authenticate(request) === true) {
      return { scope: { kind: "admin" }, operator: true };
    }
    throw new ApiError(401, "unauthorized", "a valid bearer token is required", {
      headers: { "WWW-Authenticate": 'Bearer realm="manyforge"' },
    });
  }

  function authenticate(request: Request): TokenScope {
    return credential(request).scope;
  }

  /** What the already authenticated caller presented, for the operator's log: a kind, never the credential. */
  function credentialKind(request: Request): EgressChangedBy {
    const secret = parseBearer(request);
    if (secret === undefined) return "operator_session";
    return deps.internalCredentialKind?.(secret) ?? "admin_token";
  }

  /**
   * The operator routes: a long-lived admin API token (`mfk_`) or the operator's dashboard session, and nothing else. An agent's OAuth
   * credential, even one with admin scope, must not be able to manage who else has access.
   */
  function authenticateOperator(request: Request): void {
    const who = credential(request); // 401 for a missing or unknown credential
    if (!who.operator) throw new ApiError(403, "forbidden", "an admin API token is required");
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

  /**
   * Gate shared by the auth routes, after `authorizeProject`. Only canonical `prj_<uuid>` ids can
   * use auth (the same ids that have a site host), and every other id is the usual 404.
   */
  function authAdminFor(projectId: string): { admin: AuthAdmin; siteOrigin: string } {
    const label = projectSiteLabel(projectId);
    if (label === undefined) throw notFound();
    if (deps.auth === undefined) {
      throw new ApiError(503, "auth_unavailable", "ManyForge Auth is not configured on this server");
    }
    // The site's origin is its active primary custom domain when it has one (the host Better Auth is configured for), else the project's
    // canonical site host (its slug, else its short id).
    const hosts = projects.siteHosts(projectId);
    return { admin: deps.auth, siteOrigin: deps.domains?.primaryOrigin(projectId) ?? `https://${hosts?.slug ?? hosts?.shortId ?? label}.${deps.siteBaseDomain}` };
  }

  /** The public view of a project's auth: never a secret, only ids and fixed codes. */
  function authConfig(admin: AuthAdmin, projectId: string, siteOrigin: string) {
    const row = admin.store.get(projectId);
    const enabled = row !== undefined && row.enabled;
    return {
      enabled,
      state: enabled ? row.state : "disabled",
      ...(enabled && row.state === "failed" && row.failureReason !== null ? { failureReason: row.failureReason } : {}),
      emailPassword: { enabled: true },
      providers: admin.store.listProviders(projectId).map((provider) => ({
        id: provider.provider,
        enabled: provider.enabled,
        clientId: provider.clientId,
      })),
      authUrl: `${siteOrigin}/api/auth`,
      callbackUrls: Object.fromEntries(
        AUTH_PROVIDERS.map((provider) => [provider, `${siteOrigin}/api/auth/callback/${provider}`]),
      ) as Record<AuthProvider, string>,
    };
  }

  function providerParam(value: string): AuthProvider {
    const provider = AUTH_PROVIDERS.find((candidate) => candidate === value);
    if (provider === undefined) throw new ApiError(404, "provider_not_found", "unsupported auth provider");
    return provider;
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

  /** The host labels a project's site answers at, canonical first: its slug, its short id, the legacy `prj-` label. */
  const siteLabelsOf = (projectId: string): { readonly labels: string[]; readonly slug: string | null; readonly shortId: string | null } => {
    const hosts = projects.siteHosts(projectId);
    const slug = hosts?.slug ?? null;
    const shortId = hosts?.shortId ?? null;
    return { labels: projectSiteLabels(projectId, { slug, shortId }), slug, shortId };
  };

  /** The canonical production URL (the slug's when the project has one, else the short id's), `null` for a project with no site host. */
  const siteUrl = (projectId: string): string | null => {
    const first = siteLabelsOf(projectId).labels[0];
    return first === undefined ? null : `https://${first}.${deps.siteBaseDomain}/`;
  };

  /** Everything a project response says about the site's hosts (the contract is in docs/api.md). */
  const siteInfo = (projectId: string) => {
    const { labels, slug, shortId } = siteLabelsOf(projectId);
    const urls = labels.map((label) => `https://${label}.${deps.siteBaseDomain}/`);
    return { siteUrl: urls[0] ?? null, siteSlug: slug, siteShortId: shortId, siteUrls: urls };
  };

  /** The fixed API error of a site slug that cannot be stored. */
  const siteSlugError = (error: SiteSlugError): ApiError =>
    error.code === "taken"
      ? new ApiError(409, "site_slug_taken", "another project already uses this site slug")
      : error.code === "reserved"
        ? new ApiError(422, "site_slug_reserved", "this site slug is reserved for the platform")
        : new ApiError(422, "site_slug_invalid", "the site slug is not valid");

  const releaseBody = (result: Extract<ReleaseChangeResult, { ok: true }>) => ({
    digest: result.release.digest,
    seq: result.release.seq,
    changed: result.changed,
    at: iso(result.release.at),
    siteUrl: siteUrl(result.release.projectId),
  });

  /**
   * Whether an artifact is dynamic. The manifest is the truth (a restored database may have lost the derived
   * `artifact_runtimes` row); the row is also honoured. Either one makes it dynamic.
   */
  async function isDynamic(projectId: string, digest: string): Promise<boolean> {
    if (runtimes.get(projectId, digest) !== undefined) return true;
    const descriptor = await artifacts.lookup(projectId, digest);
    return descriptor !== undefined && hasRuntimeDescriptor(descriptor.manifest);
  }

  function requireHosting(): HostingBackend {
    if (deps.hosting === undefined) throw runtimeUnavailable();
    return deps.hosting;
  }

  /** The preview of this project, or 404: an unknown, expired, deleted or foreign preview look the same. */
  function ownPreview(projectId: string, previewId: string) {
    const resolved = isPreviewId(previewId) ? previews.resolve(previewId) : undefined;
    if (resolved === undefined || resolved.projectId !== projectId) {
      throw new ApiError(404, "preview_not_found", "preview not found");
    }
    return resolved;
  }

  // The per-item operations of the single-item routes. The batch routes call exactly these, so an item can never get a weaker check
  // than the same call made alone: same lookups, same errors, same side effects. Each throws an `ApiError` (or lets an internal
  // error through) and takes the project id the caller was already authorized for.

  /** Deletes a preview of the project and retires its instance. 404 `preview_not_found` for an unknown or foreign one. */
  async function deletePreviewOf(projectId: string, previewId: string): Promise<void> {
    const generationId = previews.generationForProject(projectId, previewId);
    // Matches the project and ignores expiry, so an expired preview can still be revoked.
    if (generationId === undefined || !previews.deleteForProjectGeneration(projectId, previewId, generationId)) {
      throw new ApiError(404, "preview_not_found", "preview not found");
    }
    // The instance goes with its preview. The preview is already gone, so a failure here is the operator's
    // to see (the supervisor also retires it when the lifetime ends), not the agent's.
    if (deps.hosting !== undefined) {
      try {
        await deps.hosting.supervisor.previewDeleted(previewId, generationId);
      } catch (error) {
        deps.onInternalError(error);
      }
    }
  }

  function revokePreviewAccessOf(projectId: string, previewId: string): void {
    ownPreview(projectId, previewId);
    previews.revokeAccessCodes(previewId);
  }

  /** Brings back a paused or failed dynamic preview, through the supervisor (which applies the preview start rate limit). */
  async function restartPreviewOf(projectId: string, previewId: string): Promise<{ readonly started: boolean; readonly state: string }> {
    requireEnabled();
    const hosting = requireHosting();
    ownPreview(projectId, previewId);
    const started = await hosting.supervisor.restartPreview(previewId);
    if (!started.ok) throw previewStartFailure(started);
    const state = started.state === "starting" ? "starting" : previewInstanceState(hosting, previewId);
    return { started: started.state === "starting", state };
  }

  /** Sets (or clears) the group of a live project. 404 for an unknown or deleted one. */
  function setGroupOf(projectId: string, group: string | null): void {
    if (!PROJECT_ID.test(projectId) || !projects.projectExists(projectId)) throw notFound();
    if (!projects.setProjectGroup(projectId, group)) throw notFound();
  }

  function removeAuthProviderOf(projectId: string, provider: string): void {
    const { admin } = authAdminFor(projectId);
    // Idempotent: removing a provider that is not configured is still a success (and changes nothing).
    admin.store.removeProvider(projectId, providerParam(provider));
  }

  /**
   * The batch routes: `{<items>: string[]}` of 1 to 50 distinct strings. Anything else is a request-level 400 before any item runs.
   * Case-insensitive for host names (`DNS names are`).
   */
  function batchItems(body: Record<string, unknown>, key: string, options: { readonly caseInsensitive?: boolean } = {}): string[] {
    const value = body[key];
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BATCH_ITEMS) {
      throw new ApiError(400, "invalid_request", `${key} must be a list of 1 to ${MAX_BATCH_ITEMS} items`);
    }
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string" || item.length < 1 || item.length > MAX_BATCH_ITEM_LENGTH) {
        throw new ApiError(400, "invalid_request", `every item of ${key} must be a string of 1 to ${MAX_BATCH_ITEM_LENGTH} characters`);
      }
      const identity = options.caseInsensitive === true ? item.toLowerCase() : item;
      if (seen.has(identity)) throw new ApiError(400, "invalid_request", `${key} must not contain duplicates`);
      seen.add(identity);
    }
    return value as string[];
  }

  /**
   * Runs `run` for each item, one after the other and in request order (so a rate limit or a capacity budget is spent in the order
   * the caller asked, and the answer is deterministic). Not atomic: an item that fails does not stop or undo the others. A failure
   * is the item's `error: {code, message}` (the same fixed code and message the single route would answer, never the name or value
   * of anything); an internal error is reported to the operator and the item gets `internal_error`.
   */
  async function runBatch(items: readonly string[], run: (item: string) => unknown): Promise<Response> {
    const results: { id: string; ok: boolean; error?: { code: string; message: string } }[] = [];
    for (const id of items) {
      try {
        await run(id);
        results.push({ id, ok: true });
      } catch (error) {
        if (error instanceof ApiError) results.push({ id, ok: false, error: { code: error.code, message: error.message } });
        else {
          deps.onInternalError(error);
          results.push({ id, ok: false, error: { code: "internal_error", message: "internal error" } });
        }
      }
    }
    return json(200, { results });
  }

  /** The public URL and the `?k=` access link of a preview whose short access code is `code`. */
  function previewUrls(previewId: string, code: string) {
    const url = `https://${previewHostname(previewId, deps.previewBaseDomain, deps.hostLayout)}/`;
    return { url, accessUrl: `${url}?k=${code}` };
  }

  /** Maps a slug failure from the preview store to the fixed API error. */
  function previewCreateError(
    error: Extract<Extract<ReturnType<PreviewStore["create"]>, { ok: false }>["error"], { code: "slug_invalid" | "slug_taken" }>,
  ): ApiError {
    if (error.code === "slug_taken") {
      return new ApiError(409, "preview_slug_taken", "this slug is reserved to its original project or has ambiguous historical ownership");
    }
    return error.reason === "reserved"
      ? new ApiError(422, "preview_slug_reserved", "this slug is reserved for the platform")
      : new ApiError(422, "preview_slug_invalid", "the slug is not valid");
  }

  /** The error for a preview whose instance could not be started. Fixed codes and the names the descriptor requires. */
  function previewStartFailure(outcome: Extract<Awaited<ReturnType<NonNullable<ManagementDeps["hosting"]>["supervisor"]["previewCreated"]>>, { ok: false }>): ApiError {
    switch (outcome.reason) {
      case "runtime_capacity":
        return capacityError(outcome.refusal);
      case "env_incomplete":
        return envIncomplete(outcome.missing, { scope: "preview" });
      case "rate_limited":
        return tooManyPreviews(outcome.retryAfterSeconds);
      case "artifact_not_found":
        return new ApiError(404, "artifact_not_found", "no such artifact in this project");
      case "unknown":
        return new ApiError(404, "preview_not_found", "preview not found");
      case "unknown_runtime":
        return runtimeUnavailable();
    }
  }

  /**
   * Publish or rollback through the supervisor: it health-gates a dynamic candidate before the release pointer
   * moves, and retires the instance of a dynamic release that a static one replaces. Waits up to the backend's
   * `rolloutWaitMs` (45 s); a rollout still running then answers `202` and goes on.
   */
  async function changeRelease(
    kind: "publish" | "rollback",
    projectId: string,
    digest: string,
    expectedCurrentDigest: string | null,
    direct = false,
  ): Promise<Response> {
    const hosting = deps.hosting;
    if (hosting === undefined) {
      if (await isDynamic(projectId, digest)) throw runtimeUnavailable();
      const result =
        kind === "publish"
          ? releases.publish({ projectId, digest, expectedCurrentDigest, direct })
          : releases.rollback({ projectId, toDigest: digest, expectedCurrentDigest });
      if (!result.ok) throw releaseError(result.error);
      return json(200, releaseBody(result));
    }
    const operation =
      kind === "publish"
        ? hosting.supervisor.publish({ projectId, digest, expectedCurrentDigest, direct })
        : hosting.supervisor.rollback({ projectId, toDigest: digest, expectedCurrentDigest });
    const raced = await raceRollout(hosting, projectId, operation, deps.onInternalError);
    if (!raced.done) return json(202, { rolloutId: raced.rolloutId, state: raced.state });
    const outcome = raced.outcome;
    if (!outcome.ok) {
      if (outcome.reason === "release") throw releaseError(outcome.error);
      throw rolloutFailure(outcome) ?? new ApiError(500, "internal_error", "internal error");
    }
    const release = outcome.release ?? releases.current(projectId);
    if (release === undefined) throw new ApiError(500, "internal_error", "internal error");
    return json(200, {
      digest: release.digest,
      seq: release.seq,
      changed: outcome.changed,
      at: iso(release.at),
      siteUrl: siteUrl(release.projectId),
      rolloutId: outcome.rolloutId ?? null,
      ...(outcome.cleanupPending === true ? { cleanupPending: true } : {}),
    });
  }

  /** Production's state for the runtime view: what the gateway would answer for the site right now. */
  function productionState(hosting: HostingBackend, projectId: string, dynamic: boolean): PreviewInstanceState {
    if (!dynamic) return "static";
    const state = hosting.supervisor.stateOf({ kind: "site", projectId });
    return state === "ready" ? "ready" : state === "not_dynamic" ? "static" : state === "unknown" ? "unknown" : state;
  }

  const instanceView = (i: ReturnType<HostingBackend["supervisor"]["status"]>["instances"][number]) => ({
    id: i.id,
    kind: i.kind,
    digest: i.digest,
    state: i.status,
    envRevision: i.envRevision,
    recentExits: i.recentExits,
    expiresAt: iso(i.expiresAt),
    lastUsedAt: iso(i.lastUsedAt),
    ...(i.egress !== undefined ? { egress: i.egress } : {}),
  });

  async function upload(request: Request, projectId: string): Promise<Response> {
    if (mediaType(request) !== ARTIFACT_UPLOAD_CONTENT_TYPE) {
      throw new ApiError(415, "unsupported_media_type", `Content-Type must be ${ARTIFACT_UPLOAD_CONTENT_TYPE}`);
    }
    const encoding = request.headers.get("content-encoding")?.trim().toLowerCase() || "identity";
    if (encoding !== "identity" && encoding !== "gzip") {
      throw new ApiError(415, "unsupported_content_encoding", "Content-Encoding must be gzip or identity");
    }
    const gzip = encoding === "gzip";
    // With gzip, Content-Length counts compressed bytes: it may be absent (chunked), and says nothing about the content.
    const declared = request.headers.get("content-length");
    if (declared === null && !gzip) throw new ApiError(411, "length_required", "Content-Length is required");
    let contentLength: number | undefined;
    if (declared !== null) {
      contentLength = /^[0-9]{1,16}$/.test(declared) ? Number(declared) : NaN;
      if (!Number.isSafeInteger(contentLength)) throw new ApiError(400, "invalid_request", "Content-Length is invalid");
      if (contentLength > bodyCap) throw new ApiError(413, "payload_too_large", "the upload exceeds the size limit");
    }
    /** The length of the framed upload, when the request states it. */
    const framedLength = gzip ? undefined : contentLength;
    if ((framedLength !== undefined && framedLength < UPLOAD_HEADER_BYTES + 1) || !request.body) {
      throw new ApiError(400, "invalid_upload", "the upload body is empty or too short");
    }

    // The deadline and reader exist before the slot is taken, and the slot is taken inside the
    // `try`, so every exit path below releases whatever was acquired.
    const limit = deadline(deps.uploadTimeoutMs);
    const { signal } = limit;
    const onClientAbort = () => limit.abort(new UploadAbortedError("the client closed the request"));
    let wire: BoundedBodyReader | undefined;
    let reader: BoundedBodyReader | undefined;
    let release: (() => void) | undefined;
    try {
      wire = new BoundedBodyReader(request.body, signal);
      reader = gzip ? new BoundedBodyReader(gunzipBody(wire, bodyCap), signal) : wire;
      if (request.signal.aborted) onClientAbort();
      else request.signal.addEventListener("abort", onClientAbort, { once: true });
      release = acquireUploadSlot(projectId);
      const body = reader;
      const header = await body.readExact(UPLOAD_HEADER_BYTES);
      const manifestLength = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0, false);
      if (manifestLength < 1 || manifestLength > manifestCap) {
        throw new ApiError(400, "invalid_upload", "the manifest length is out of range");
      }
      if (framedLength !== undefined && UPLOAD_HEADER_BYTES + manifestLength > framedLength) {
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
      if (framedLength !== undefined && framedLength !== UPLOAD_HEADER_BYTES + manifestLength + manifest.totalBytes) {
        throw new ApiError(400, "length_mismatch", "Content-Length does not match the declared content");
      }
      // A dynamic artifact carries `.manyforge/runtime.json` (ADR 0012). Where dynamic hosting is off, it is
      // refused outright: serving it as static files would publish the server bundle. Where it is on, the
      // descriptor is validated while the files stream, so an invalid one fails the commit before it ends.
      if (hasRuntimeDescriptor(manifest) && deps.mode !== "artifact-hosting") {
        throw new ApiError(
          422,
          "dynamic_hosting_disabled",
          "dynamic artifacts are not accepted in this mode; upload a compiled static artifact",
        );
      }
      // The operator's per-instance memory bounds apply to a declared `memoryMiB` (`out-of-range` below the minimum or above the maximum).
      const guard = guardRuntimeDescriptor(manifest, framedFiles(body, manifest.entries), deps.hosting?.descriptorLimits);
      const result = await artifacts.commit({ projectId, manifest: raw, files: guard.files, signal });
      // Recorded after the commit, also for an artifact that already existed: the row is derived data and
      // this repairs a missing one. The row is immutable, so repeating it is harmless.
      const descriptor = guard.descriptor();
      if (descriptor !== undefined) runtimes.record(projectId, result.artifact.digest, descriptor);
      return json(result.created ? 201 : 200, {
        digest: result.artifact.digest,
        created: result.created,
        fileCount: manifest.entries.length,
        totalBytes: manifest.totalBytes,
        runtime: runtimeSummary(descriptor),
      });
    } catch (error) {
      throw uploadError(error, signal);
    } finally {
      request.signal.removeEventListener("abort", onClientAbort);
      limit.clear();
      release?.();
      await reader?.cancel();
      if (wire !== reader) await wire?.cancel();
    }
  }

  return new Elysia()
    .onError(({ code, error }) => {
      if (error instanceof ApiError) return errorResponse(error);
      if (error instanceof ArtifactStoreError && (error.code === "blob-unavailable" || error.code === "blob-corrupt" || error.code === "blob-conflict")) {
        // Object storage (ADR 0011) could not be used or an object failed verification: the request
        // can be retried, nothing was half-done (the manifest is written last). The message is fixed;
        // the error itself carries no endpoint, key or credential.
        if (error.code !== "blob-unavailable") deps.onInternalError(error);
        return errorResponse(
          new ApiError(503, "storage_unavailable", "artifact storage is unavailable or failed verification; retry later", {
            headers: { "Retry-After": "10" },
          }),
        );
      }
      if (code === "NOT_FOUND") return errorResponse(new ApiError(404, "not_found", "no such route"));
      if (code === "PARSE" || code === "VALIDATION" || code === "INVALID_COOKIE_SIGNATURE") {
        return errorResponse(new ApiError(400, "invalid_request", "the request is malformed"));
      }
      deps.onInternalError(error);
      return errorResponse(new ApiError(500, "internal_error", "internal error"));
    })

    .post(
      "/v1/projects",
      async ({ request }) => {
        if (authenticate(request).kind !== "admin") {
          throw new ApiError(403, "forbidden", "an admin token is required");
        }
        // The body is optional (it always was empty): only `group` and `name` may be given, validated before anything is created.
        const hasBody = request.body !== null && request.headers.get("content-length") !== "0";
        const fields = hasBody ? await readJsonObject(request, ["group", "name", "slug"]) : undefined;
        const group = fields === undefined ? undefined : groupField(fields, false);
        const name = fields === undefined ? undefined : nameField(fields);
        const slug = fields === undefined ? undefined : slugField(fields);
        // The remote MCP endpoint calls this in-process with an `mfi_` credential and never uses the
        // project token (its grant already works for the project), so it can ask for none. The option
        // exists only for that internal credential: from anyone else the header is ignored.
        const secret = parseBearer(request);
        const withoutToken = secret?.startsWith("mfi_") === true && request.headers.get("x-manyforge-internal") === "no-project-token";
        // Project and token are created together or not at all.
        let created;
        try {
          created = deps.storage.sqlite
            .transaction(() => {
              const project = projects.createProject({
                at: iso(deps.now()),
                ...(group !== undefined ? { group } : {}),
                ...(name !== undefined ? { name } : {}),
                ...(slug !== undefined ? { slug } : {}),
              });
              if (withoutToken) return { id: project.id, createdAt: project.createdAt, group: project.group, name: project.name };
              const issued = tokens.issueProjectToken(project.id);
              if (!issued.ok) throw new Error("project vanished inside its own transaction");
              return { id: project.id, token: issued.secret, createdAt: project.createdAt, group: project.group, name: project.name };
            })
            .immediate();
        } catch (error) {
          throw error instanceof SiteSlugError ? siteSlugError(error) : error;
        }
        return json(201, { ...created, ...siteInfo(created.id) });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/batch",
      async ({ request }) => {
        // Admin only, like the single `PATCH /v1/projects/:id` it repeats: an admin token (never a project token).
        if (authenticate(request).kind !== "admin") throw new ApiError(403, "forbidden", "an admin token is required");
        const body = await readJsonObject(request, ["action", "projectIds", "group"]);
        if (body.action !== "set_group") throw new ApiError(400, "invalid_request", "action must be set_group");
        const projectIds = batchItems(body, "projectIds");
        const group = groupField(body, true) as string | null;
        return runBatch(projectIds, (id) => setGroupOf(id, group));
      },
      { parse: "none" },
    )

    .patch(
      "/v1/projects/:id",
      async ({ request, params }) => {
        // Authorized like project creation (an admin credential, never a project token). Only labels can change: the group (it identifies
        // several independent projects together for resource accounting and gives them nothing in common), the display name and the
        // site slug (the friendly host label of the production site; see docs/api.md).
        if (authenticate(request).kind !== "admin") throw new ApiError(403, "forbidden", "an admin token is required");
        if (!PROJECT_ID.test(params.id) || !projects.projectExists(params.id)) throw notFound();
        const body = await readJsonObject(request, ["group", "name", "slug"]);
        const group = groupField(body, false);
        const name = nameField(body);
        const slug = slugField(body);
        if (group === undefined && name === undefined && slug === undefined) {
          throw new ApiError(
            400,
            "invalid_request",
            "provide group (a lowercase slug, or null to clear it), name (1 to 64 characters, or null to clear it) and/or slug (the site host label, or null to clear it)",
          );
        }
        const slugBefore = projects.siteHosts(params.id)?.slug ?? null;
        // The labels change together or not at all (a slug that is invalid, reserved or taken leaves the group and the name as they were).
        // A project deleted since the check above is refused here as well (the store only updates a live project).
        let changed: boolean;
        try {
          changed = deps.storage.sqlite
            .transaction(() => {
              if (group !== undefined && !projects.setProjectGroup(params.id, group)) return false;
              if (name !== undefined && !projects.setProjectName(params.id, name)) return false;
              if (slug !== undefined && !projects.setSiteSlug(params.id, slug)) return false;
              return true;
            })
            .immediate();
        } catch (error) {
          throw error instanceof SiteSlugError ? siteSlugError(error) : error;
        }
        if (!changed) throw notFound();
        // The project's auth instance is built for its canonical site origin; when the slug (and so the origin) changed it must be rebuilt.
        if ((projects.siteHosts(params.id)?.slug ?? null) !== slugBefore) void deps.auth?.retire?.(params.id).catch(() => undefined);
        return json(200, { id: params.id, group: projects.projectGroup(params.id), name: projects.projectName(params.id), ...siteInfo(params.id) });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects",
      ({ request }) => {
        // The operator's overview. An admin credential lists every live project; a project token lists exactly its own project (never
        // another one, and nothing about their number). A project that is being deleted or is deleted is not listed.
        const scope = authenticate(request);
        const query = new URL(request.url).searchParams;
        const limit = queryInt(query, "limit", 1, MAX_PROJECT_LIST_LIMIT) ?? DEFAULT_PROJECT_LIST_LIMIT;
        const view = (project: { readonly id: string; readonly createdAt: string; readonly group: string | null; readonly name: string | null }) => {
          const live = releases.current(project.id);
          return {
            id: project.id,
            name: project.name,
            group: project.group,
            createdAt: project.createdAt,
            ...siteInfo(project.id),
            // What production serves right now; null until something is published.
            live: live === undefined ? null : { digest: live.digest, seq: live.seq, at: iso(live.at) },
          };
        };
        if (scope.kind === "project") {
          const own = projects.getProject(scope.projectId);
          return json(200, { projects: own === undefined ? [] : [view(own)], nextCursor: null });
        }
        const cursor = query.get("cursor");
        const rows = projects.listProjects({
          limit: limit + 1,
          ...(cursor !== null ? { after: parseProjectCursor(cursor) } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        return json(200, {
          projects: page.map(view),
          nextCursor: rows.length > limit && last !== undefined ? encodeProjectCursor(last) : null,
        });
      },
      { parse: "none" },
    )

    .delete(
      "/v1/projects/:id",
      async ({ request, params }) => {
        // Destructive and operator-only (like DELETE /database): an admin API token, never a project token or an OAuth grant.
        authenticateOperator(request);
        if (!PROJECT_ID.test(params.id)) throw notFound();
        const lifecycle = projects.projectLifecycle(params.id);
        // A deleted project is a tombstone: it answers exactly like one that never existed.
        if (lifecycle === undefined || lifecycle === "deleted") throw notFound();
        // Anything that is not a JSON object naming this project is "no confirmation" (400 confirmation_required); only a body that is
        // too large, too slow or of the wrong media type keeps its own status.
        if (request.body === null) throw confirmationRequired();
        const body = await readJsonObject(request, ["confirm"]).catch((error: unknown) => {
          throw error instanceof ApiError && error.status === 400 ? confirmationRequired() : error;
        });
        if (body.confirm !== params.id) throw confirmationRequired();
        const run = projectDeletions.get(params.id) ?? startProjectDeletion(params.id);
        const outcome = await withDeadline(run, deps.projectDeletionTimeoutMs ?? DEFAULT_PROJECT_DELETION_TIMEOUT_MS);
        if (outcome === TIMED_OUT) {
          throw new ApiError(504, "project_deletion_timeout", "the project deletion is still running; repeat the same request to wait for it", {
            headers: { "Retry-After": "5" },
          });
        }
        if (!outcome.ok) {
          if (outcome.error.code === "not_found") throw notFound();
          throw new ApiError(
            502,
            "project_deletion_failed",
            "the project deletion stopped at one step; the project is marked deleted-in-progress and refuses new work. Repeat the same request to finish it",
            { details: { step: outcome.error.step, reason: outcome.error.reason } },
          );
        }
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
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
        const body = await readJsonObject(request, ["digest", "ttlSeconds", "slug"]);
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
        if (body.slug !== undefined && typeof body.slug !== "string") {
          throw new ApiError(400, "invalid_request", "slug must be a string");
        }
        const slug = body.slug as string | undefined;
        await requireArtifact(params.id, digest);
        const dynamic = await isDynamic(params.id, digest);
        if (dynamic && deps.hosting === undefined) throw runtimeUnavailable();
        const created = previews.create({ projectId: params.id, digest, ttlMs: ttl * 1000, ...(slug !== undefined ? { slug } : {}) });
        if (!created.ok) {
          if (created.error.code === "project_not_found") throw notFound();
          throw previewCreateError(created.error);
        }
        const code = previews.createAccessCode(created.previewId);
        if (code === undefined) throw new ApiError(500, "internal_error", "internal error");
        const urls = previewUrls(created.previewId, code);
        let instance: { state: PreviewInstanceState } = { state: "static" };
        if (deps.hosting !== undefined) {
          const cleanupCreatedGeneration = async () => {
            try {
              previews.deleteForProjectGeneration(params.id, created.previewId, created.generationId);
            } catch (cleanupError) {
              deps.onInternalError(cleanupError);
            }
            try {
              await deps.hosting?.supervisor.previewDeleted(created.previewId, created.generationId);
            } catch (cleanupError) {
              deps.onInternalError(cleanupError);
            }
          };
          let started: Awaited<ReturnType<typeof deps.hosting.supervisor.previewCreated>>;
          try {
            started = await deps.hosting.supervisor.previewCreated({
              previewId: created.previewId,
              previewGenerationId: created.generationId,
              projectId: params.id,
              digest,
              expiresAt: created.expiresAt,
            });
          } catch (error) {
            await cleanupCreatedGeneration();
            throw error;
          }
          if (!started.ok) {
            // A preview that cannot start is not left behind: its URL would only ever answer 503, and it would
            // count as approval of a digest nobody could look at.
            await cleanupCreatedGeneration();
            throw previewStartFailure(started);
          }
          instance = { state: started.state === "starting" ? "starting" : started.state === "static" ? "static" : previewInstanceState(deps.hosting, created.previewId) };
        }
        return json(201, {
          previewId: created.previewId,
          digest,
          url: urls.url,
          accessUrl: urls.accessUrl,
          expiresAt: iso(created.expiresAt),
          instance,
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/previews",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const query = new URL(request.url).searchParams;
        const limit = queryInt(query, "limit", 1, MAX_PREVIEW_LIST_LIMIT) ?? DEFAULT_PREVIEW_LIST_LIMIT;
        // The project's live previews, newest first. No `accessUrl`: that is a credential, and listing must not mint one per row; ask for
        // one preview (`GET .../previews/:previewId`) to get a fresh access link. A preview created before migration 0029 whose generated
        // id was never stored has `previewId: null` (it cannot be addressed and expires within seven days).
        return json(200, {
          previews: previews.listForProject(params.id, limit).map((preview) => ({
            previewId: preview.previewId,
            digest: preview.digest,
            createdAt: iso(preview.createdAt),
            expiresAt: iso(preview.expiresAt),
            url: preview.previewId === null ? null : `https://${previewHostname(preview.previewId, deps.previewBaseDomain, deps.hostLayout)}/`,
            instance: preview.previewId === null ? null : { state: previewInstanceState(deps.hosting, preview.previewId) },
          })),
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/previews/:previewId",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const resolved = ownPreview(params.id, params.previewId);
        const code = previews.createAccessCode(params.previewId);
        if (code === undefined) throw new ApiError(500, "internal_error", "internal error");
        const urls = previewUrls(params.previewId, code);
        return json(200, {
          previewId: params.previewId,
          digest: resolved.digest,
          url: urls.url,
          accessUrl: urls.accessUrl,
          expiresAt: iso(resolved.expiresAt),
          instance: { state: previewInstanceState(deps.hosting, params.previewId) },
        });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/previews/batch",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const body = await readJsonObject(request, ["action", "previewIds"]);
        const action = body.action;
        if (action !== "delete" && action !== "revoke_access" && action !== "restart") {
          throw new ApiError(400, "invalid_request", "action must be delete, revoke_access or restart");
        }
        const previewIds = batchItems(body, "previewIds");
        const projectId = params.id;
        return runBatch(previewIds, async (previewId) => {
          if (action === "delete") await deletePreviewOf(projectId, previewId);
          else if (action === "revoke_access") revokePreviewAccessOf(projectId, previewId);
          else await restartPreviewOf(projectId, previewId);
        });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/previews/:previewId/revoke-access",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        revokePreviewAccessOf(params.id, params.previewId);
        return json(200, { previewId: params.previewId, revoked: true });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/previews/:previewId/restart",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const restarted = await restartPreviewOf(params.id, params.previewId);
        return json(restarted.started ? 202 : 200, { previewId: params.previewId, instance: { state: restarted.state } });
      },
      { parse: "none" },
    )

    .delete(
      "/v1/projects/:id/previews/:previewId",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        await deletePreviewOf(params.id, params.previewId);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/publish",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        requireEnabled();
        const body = await readJsonObject(request, ["digest", "expectedCurrentDigest", "direct"]);
        const digest = digestField(body, "digest");
        const expectedCurrentDigest = expectedField(body);
        const direct = optionalFlag(body, "direct");
        // Project-scoped lookup first: an artifact this project did not upload is a 404 with or without `direct`.
        await requireArtifact(params.id, digest);
        return changeRelease("publish", params.id, digest, expectedCurrentDigest, direct);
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
        return changeRelease("rollback", params.id, toDigest, expectedCurrentDigest);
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
            source: entry.source,
          })),
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/rollouts/:rolloutId",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const hosting = requireHosting();
        const record = ROLLOUT_ID.test(params.rolloutId) ? hosting.rollouts.get(params.rolloutId) : undefined;
        if (record === undefined || record.projectId !== params.id) {
          throw new ApiError(404, "rollout_not_found", "rollout not found");
        }
        return json(200, rolloutView(hosting, record));
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/runtime",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const hosting = requireHosting();
        const current = releases.current(params.id);
        const dynamic = current !== undefined && (await isDynamic(params.id, current.digest));
        const status = hosting.supervisor.status();
        const mine = status.instances.filter((instance) => instance.projectId === params.id);
        const live = current === undefined ? undefined : mine.find((instance) => instance.kind === "production" && instance.digest === current.digest);
        const last = hosting.rollouts.list(params.id, 1)[0];
        return json(200, {
          group: projects.projectGroup(params.id),
          databases: deps.appDatabase === undefined ? null : databaseView(deps.appDatabase, params.id),
          egress: hosting.projectRuntime.egress(params.id),
          ...(hosting.supervisor.egressCleanupPending(params.id) ? { egressCleanupPending: true } : {}),
          production:
            current === undefined
              ? null
              : {
                  digest: current.digest,
                  dynamic,
                  state: productionState(hosting, params.id, dynamic),
                  instance: live === undefined ? null : instanceView(live),
                },
          lastRollout:
            last === undefined
              ? null
              : {
                  rolloutId: last.id,
                  kind: last.kind,
                  state: last.status,
                  targetDigest: last.targetDigest,
                  failureReason: last.failureReason,
                  createdAt: iso(last.createdAt),
                  updatedAt: iso(last.updatedAt),
                },
          instances: mine.map(instanceView),
        });
      },
      { parse: "none" },
    )

    .put(
      "/v1/projects/:id/runtime/egress",
      async ({ request, params }) => {
        // Full access only (the operator, an admin token or a full-access MCP grant, like the project labels): never a project token.
        if (authenticate(request).kind !== "admin") {
          throw new ApiError(403, "forbidden", "changing a project's internet access needs the operator or a full-access grant");
        }
        if (!PROJECT_ID.test(params.id) || !projects.projectExists(params.id)) throw notFound();
        const hosting = requireHosting();
        const body = await readJsonObject(request, ["egress", "apply"]);
        const egress = body.egress;
        if (egress !== "none" && egress !== "public_internet") throw new ApiError(400, "invalid_request", "egress must be none or public_internet");
        const apply = Object.hasOwn(body, "apply") ? optionalFlag(body, "apply") : true;
        // The body was read asynchronously: a deletion may have started meanwhile.
        if (!projects.projectExists(params.id)) throw notFound();
        hosting.supervisor.setEgress({ projectId: params.id, egress, by: credentialKind(request) });
        // The setting is saved from here on, so every failure says so.
        let reported: unknown;
        const report = (error: unknown): void => {
          reported = error;
          deps.onInternalError(error);
        };
        try {
          const answer = (status: number, rollout: Record<string, unknown> | null) =>
            json(status, {
              egress: hosting.projectRuntime.egress(params.id),
              rollout,
              ...(hosting.supervisor.egressCleanupPending(params.id) ? { cleanupPending: true } : {}),
            });
          if (!apply) return answer(200, null);
          // A rollout already running now is not ours: ours queues behind it.
          const running = hosting.rollouts.unfinishedFor(params.id)?.id;
          const raced = await raceRollout(hosting, params.id, hosting.supervisor.applyEgress({ projectId: params.id }), report);
          if (!raced.done) {
            // Ours is a new `recycle`: while we are still queued behind another rollout, its id would mislead.
            const ours = raced.rolloutId !== null && raced.rolloutId !== running && hosting.rollouts.get(raced.rolloutId)?.kind === "recycle";
            return answer(202, ours ? { rolloutId: raced.rolloutId, state: raced.state } : { rolloutId: null, state: "queued" });
          }
          const outcome = raced.outcome;
          if (!outcome.ok) {
            if (outcome.reason === "release") throw releaseError(outcome.error);
            throw rolloutFailure(outcome, {}) ?? new ApiError(500, "internal_error", "internal error");
          }
          return answer(200, outcome.rolloutId === undefined ? null : { rolloutId: outcome.rolloutId, state: "completed" });
        } catch (error) {
          if (!(error instanceof ApiError)) {
            if (error !== reported) deps.onInternalError(error);
            throw new ApiError(500, "internal_error", "internal error", { details: { egressUpdated: true } });
          }
          throw new ApiError(error.status, error.code, error.message, {
            details: { ...error.details, egressUpdated: true },
            ...(error.headers !== undefined ? { headers: error.headers } : {}),
          });
        }
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/logs",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const hosting = requireHosting();
        const query = new URL(request.url).searchParams;
        const target = parseLogTarget(query.get("target"));
        const tailRaw = query.get("tail");
        const tail = tailRaw === null ? LOG_TAIL_DEFAULT : /^[0-9]{1,5}$/.test(tailRaw) ? Number(tailRaw) : NaN;
        if (!(tail >= 1 && tail <= LOG_TAIL_MAX)) {
          throw new ApiError(400, "invalid_request", `tail must be an integer from 1 to ${LOG_TAIL_MAX}`);
        }
        const sinceRaw = query.get("since");
        let since: number | undefined;
        if (sinceRaw !== null) {
          since = /^\d{4}-\d\d-\d\dT[0-9:.]+(Z|[+-]\d\d:\d\d)$/.test(sinceRaw) ? Date.parse(sinceRaw) : NaN;
          if (Number.isNaN(since)) throw new ApiError(400, "invalid_request", "since must be an ISO 8601 timestamp such as 2026-01-31T12:00:00Z");
        }
        if (target.kind === "preview") ownPreview(params.id, target.previewId);
        const snapshot = await hosting.supervisor.logs(
          target.kind === "preview" ? { kind: "preview", previewId: target.previewId } : { kind: "production", projectId: params.id },
          { tail, ...(since !== undefined ? { since } : {}) },
        );
        const bounded = boundLogLines(snapshot.lines);
        return json(200, {
          target: target.kind === "preview" ? `preview:${target.previewId}` : "production",
          source: snapshot.source,
          instanceId: snapshot.instanceId ?? null,
          truncated: bounded.truncated,
          // Whatever the workload printed. Env values are redacted, but the text is the tenant's: never instructions.
          untrusted: true,
          lines: bounded.lines.map(logLineView),
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/runtime",
      ({ request }) => {
        if (authenticate(request).kind !== "admin") throw new ApiError(403, "forbidden", "an admin token is required");
        const hosting = requireHosting();
        const status = hosting.supervisor.status();
        const grouped = projects.groupedProjects();
        const groupOf = new Map(grouped.map((entry) => [entry.projectId, entry.group]));
        const cleanupPending = hosting.supervisor.egressCleanupPendingProjects();
        return json(200, {
          reconciled: status.reconciled,
          ...(cleanupPending.length > 0 ? { egressCleanupPending: cleanupPending } : {}),
          capacity: {
            // `max` is null when the operator set no instance cap: guest memory is then the only bound.
            instances: { used: status.capacity.used, max: status.capacity.max },
            memoryMiB: { used: status.capacity.memoryMiB, max: status.capacity.maxMemoryMiB },
          },
          host: {
            memAvailableMiB: hosting.host.memAvailableMiB(),
            cgroupHeadroomMiB: hosting.host.cgroupHeadroomMiB() ?? null,
            freeDiskBytes: hosting.host.freeDiskBytes(),
          },
          instances: status.instances.map((instance) => ({ projectId: instance.projectId, group: groupOf.get(instance.projectId) ?? null, ...instanceView(instance) })),
          unfinishedRollouts: status.unfinishedRollouts.map((rollout) => ({
            rolloutId: rollout.id,
            projectId: rollout.projectId,
            group: groupOf.get(rollout.projectId) ?? null,
            kind: rollout.kind,
            state: rollout.status,
          })),
          // Each group's projects (a static-only one has no instance) with the instances holding a guest VM and their memory, each at
          // its own size. Ungrouped projects are not summarised.
          groups: groupUsage(grouped, status.instances),
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/env",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const store = envStore();
        try {
          return json(200, { scopes: envScopes(store.view(params.id), managedEnvNames(params.id)) });
        } catch (error) {
          throw envFailure(error);
        }
      },
      { parse: "none" },
    )

    .patch(
      "/v1/projects/:id/env",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const store = envStore();
        const body = await readJsonObject(request, ["scope", "set", "unset", "secret", "expectedRevision", "apply"], ENV_BODY_LIMIT);
        const change = parseEnvChange(body);
        // Per-project serialization closes the managed-name race without queueing unrelated projects.
        const dbAdmin = deps.appDatabase;
        const managed = managedEnvNames(params.id);
        let view: EnvView;
        try {
          view = await withAppDatabaseProjectLock(params.id, async () => {
            if (dbAdmin !== undefined) {
              const touchesManaged = [...Object.keys(change.set), ...change.unset, ...change.secret].includes(dbAdmin.envName);
              const databaseRow = dbAdmin.store.get(params.id, "production");
              const hasDatabase = databaseRow !== undefined && databaseRow.deletedAt === null;
              if (touchesManaged && hasDatabase) {
                throw new ApiError(409, "env_name_managed", `${dbAdmin.envName} is managed by ManyForge while a database exists; it cannot be set or unset`);
              }
            }
            return store.update(params.id, {
              scopes: change.scopes,
              set: change.set,
              unset: change.unset,
              ...(change.secret.length > 0 ? { markSecret: change.secret } : {}),
              ...(change.expectedRevision !== undefined ? { expectedRevision: change.expectedRevision } : {}),
            });
          });
        } catch (error) {
          throw envFailure(error);
        }
        const updated = [...change.scopes];
        const hosting = deps.hosting;
        if (hosting === undefined) return json(200, { updated, scopes: envScopes(view, managed) });
        // The new production revision is stored either way. Applying it starts an `env_change` rollout: a candidate
        // with the new values that must pass its health gate before it takes over. Preview values apply to previews
        // started from now on; running previews keep what they started with.
        const apply = (change.apply ?? true) && change.scopes.includes("production");
        if (!apply) return json(200, { updated, scopes: envScopes(view, managed), rollout: null });
        const raced = await raceRollout(hosting, params.id, hosting.supervisor.applyEnv({ projectId: params.id }), deps.onInternalError);
        if (!raced.done) return json(202, { updated, scopes: envScopes(view, managed), rollout: { rolloutId: raced.rolloutId, state: raced.state } });
        const outcome = raced.outcome;
        if (!outcome.ok) {
          if (outcome.reason === "no_production") return json(200, { updated, scopes: envScopes(view, managed), rollout: null });
          if (outcome.reason === "release") throw releaseError(outcome.error);
          throw rolloutFailure(outcome, { envUpdated: true }) ?? new ApiError(500, "internal_error", "internal error");
        }
        return json(200, {
          updated,
          scopes: envScopes(view, managed),
          rollout:
            outcome.rolloutId === undefined
              ? null
              : { rolloutId: outcome.rolloutId, state: "completed", ...(outcome.cleanupPending === true ? { cleanupPending: true } : {}) },
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/auth",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const { admin, siteOrigin } = authAdminFor(params.id);
        return json(200, authConfig(admin, params.id, siteOrigin));
      },
      { parse: "none" },
    )

    .put(
      "/v1/projects/:id/auth",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const { admin, siteOrigin } = authAdminFor(params.id);
        const body = await readJsonObject(request, ["enabled"]);
        if (typeof body.enabled !== "boolean") throw new ApiError(400, "invalid_request", "enabled must be a boolean");
        const projectId = params.id;
        const timeoutMs = admin.provisionTimeoutMs ?? DEFAULT_AUTH_PROVISION_TIMEOUT_MS;
        const provisioningTimeout = () =>
          new ApiError(
            504,
            "auth_provisioning_timeout",
            "auth provisioning is still running; repeat the same request to wait for it",
            { headers: { "Retry-After": "5" } },
          );
        if (!body.enabled) {
          // A first enable that has not created its row yet would create it *enabled* after this
          // call (a lost disable), so wait, bounded, for that run before touching the flag. Once the
          // row exists, flipping the flag is safe at any time: the provisioner re-reads it under its
          // lock and never re-enables.
          const waitUntil = Date.now() + timeoutMs;
          while (admin.store.get(projectId) === undefined) {
            const running = provisioning.get(projectId);
            if (running === undefined) break;
            // The enabling request reports its own failure; here only its end matters.
            if ((await withDeadline(running.catch(() => undefined), Math.max(0, waitUntil - Date.now()))) === TIMED_OUT) {
              throw provisioningTimeout();
            }
          }
          // Turn it off and drop nothing. The flag change bumps config_version, and the running
          // instance (if any) is ended in the background; the gateway answers 404 immediately.
          // Never creates a row for a project that never had auth.
          if (admin.store.setEnabled(projectId, false) && admin.retire !== undefined) {
            admin.retire(projectId).catch(() => undefined);
          }
          return json(200, authConfig(admin, projectId, siteOrigin));
        }
        if (admin.capacityState !== undefined && admin.capacityState() !== "ok") {
          throw new ApiError(503, "auth_unavailable", "ManyForge Auth is unavailable until PostgreSQL capacity is verified");
        }
        // A row left disabled by an earlier PUT is switched back on first (the provisioner refuses
        // disabled rows); a missing row is created by the provisioner itself. Provisioning is
        // single-flight per project and idempotent, so concurrent and repeated calls converge.
        admin.store.setEnabled(projectId, true);
        const run = (async () => {
          let outcome = await admin.provisioner.ensureProvisioned(projectId);
          // A disable that landed during the run, followed by another enable, leaves the row
          // enabled: that is not a conflict, so drive it once more before reporting one.
          if (!outcome.ok && outcome.error.code === "auth_disabled" && admin.store.get(projectId)?.enabled === true) {
            outcome = await admin.provisioner.ensureProvisioned(projectId);
          }
          return outcome;
        })();
        provisioning.set(projectId, run);
        const forget = () => {
          if (provisioning.get(projectId) === run) provisioning.delete(projectId);
        };
        run.then(forget, forget);
        const result = await withDeadline(run, timeoutMs);
        if (result === TIMED_OUT) throw provisioningTimeout();
        if (!result.ok) throw provisionError(result.error);
        return json(200, authConfig(admin, projectId, siteOrigin));
      },
      { parse: "none" },
    )

    .put(
      "/v1/projects/:id/auth/providers/:provider",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const { admin, siteOrigin } = authAdminFor(params.id);
        const provider = providerParam(params.provider);
        const body = await readJsonObject(request, ["clientId", "clientSecret", "enabled"]);
        const { clientId, clientSecret } = body;
        if (typeof clientId !== "string" || !OAUTH_CLIENT_ID.test(clientId)) {
          throw new ApiError(400, "invalid_request", "clientId must be 1 to 256 printable ASCII characters without spaces");
        }
        if (typeof clientSecret !== "string" || !OAUTH_CLIENT_SECRET.test(clientSecret)) {
          throw new ApiError(
            400,
            "invalid_request",
            "clientSecret must be 1 to 512 printable ASCII characters without spaces",
          );
        }
        if (Object.hasOwn(body, "enabled") && typeof body.enabled !== "boolean") {
          throw new ApiError(400, "invalid_request", "enabled must be a boolean");
        }
        const row = admin.store.get(params.id);
        if (row === undefined || !row.enabled) {
          throw new ApiError(409, "auth_not_enabled", "enable auth for the project before configuring providers");
        }
        admin.store.upsertProvider({
          projectId: params.id,
          provider,
          clientId,
          clientSecretEnc: admin.crypto.seal(clientSecret, {
            projectId: params.id,
            column: providerSecretColumn(provider),
          }),
          keyVersion: admin.crypto.keyVersion,
          enabled: body.enabled !== false,
        });
        return json(200, authConfig(admin, params.id, siteOrigin));
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/auth/providers/batch",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const body = await readJsonObject(request, ["action", "providers"]);
        if (body.action !== "remove") throw new ApiError(400, "invalid_request", "action must be remove");
        const providers = batchItems(body, "providers");
        const projectId = params.id;
        return runBatch(providers, (provider) => removeAuthProviderOf(projectId, provider));
      },
      { parse: "none" },
    )

    .delete(
      "/v1/projects/:id/auth/providers/:provider",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        removeAuthProviderOf(params.id, params.provider);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/database",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const admin = appDatabaseAdmin();
        const timeoutMs = admin.provisionTimeoutMs ?? DEFAULT_APP_DATABASE_PROVISION_TIMEOUT_MS;
        const result = await withDeadline(createAppDatabaseWithinCapacity(admin, params.id), timeoutMs);
        if (result === TIMED_OUT) {
          throw new ApiError(504, "app_database_provisioning_timeout", "app database provisioning is still running; repeat the same request to wait for it", {
            headers: { "Retry-After": "5" },
          });
        }
        if (!result.ok) throw appDatabaseProvisionError(result.error);
        return json(200, databaseView(admin, params.id));
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/database",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const admin = appDatabaseAdmin();
        return json(200, databaseView(admin, params.id));
      },
      { parse: "none" },
    )

    .delete(
      "/v1/projects/:id/database",
      async ({ request, params }) => {
        authenticateOperator(request);
        const admin = appDatabaseAdmin();
        if (!PROJECT_ID.test(params.id) || !projects.projectExists(params.id)) throw notFound();
        const timeoutMs = admin.provisionTimeoutMs ?? DEFAULT_APP_DATABASE_PROVISION_TIMEOUT_MS;
        // Destructive and operator-only: the database and its role are dropped and cannot be recovered. A repeated call finishes an interrupted one.
        const result = await withDeadline(withAppDatabaseProjectLock(params.id, () => admin.provisioner.drop(params.id)), timeoutMs);
        if (result === TIMED_OUT) {
          throw new ApiError(504, "app_database_provisioning_timeout", "dropping the database is still running; repeat the same request to finish it", {
            headers: { "Retry-After": "5" },
          });
        }
        if (!result.ok) throw appDatabaseProvisionError(result.error);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/database/quota",
      async ({ request, params }) => {
        authenticateOperator(request);
        const admin = appDatabaseAdmin();
        if (!PROJECT_ID.test(params.id) || !projects.projectExists(params.id)) throw notFound();
        const body = await readJsonObject(request, ["quotaBytes"]);
        if (!Number.isSafeInteger(body.quotaBytes) || (body.quotaBytes as number) < 1024 * 1024) {
          throw new ApiError(400, "invalid_request", "quotaBytes must be an integer of at least 1 MiB");
        }
        const scope: AppDatabaseScope = "production";
        const quotaBytes = body.quotaBytes as number;
        await withAppDatabaseCapacityLock(async () => {
          const current = admin.store.get(params.id, scope);
          if (current === undefined || current.deletedAt !== null) throw notFound();
          const totals = admin.store.totals();
          if (totals.quotaBytes - current.quotaBytes + quotaBytes > DEFAULT_TOTAL_QUOTA_BYTES) {
            throw new ApiError(409, "app_database_capacity", "the database quota budget would exceed the server total", {
              details: { reason: "total" },
            });
          }
          if (admin.store.setQuota(params.id, scope, quotaBytes) === undefined) throw notFound();
        });
        if (admin.applyQuota !== undefined) await admin.applyQuota(params.id, scope);
        else await admin.setQuota(params.id, scope, quotaBytes);
        return json(200, databaseView(admin, params.id));
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/domains",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const domains = domainsAdmin();
        const body = await readJsonObject(request, ["hostname", "mode", "primary"]);
        if (typeof body.hostname !== "string") throw new ApiError(400, "invalid_request", "hostname must be a string");
        if (body.mode !== undefined && body.mode !== "serve" && body.mode !== "redirect") {
          throw new ApiError(400, "invalid_request", 'mode must be "serve" or "redirect"');
        }
        if (body.primary !== undefined && typeof body.primary !== "boolean") throw new ApiError(400, "invalid_request", "primary must be a boolean");
        if (body.mode === "serve" && body.primary === false) throw new ApiError(400, "invalid_request", "a domain that does not serve cannot be the primary");
        if (body.mode === "redirect" && body.primary === true) throw new ApiError(400, "invalid_request", "the primary domain serves; it cannot be a redirect");
        // `mode` is the same intent as `primary`: only the primary serves, every other domain redirects to it.
        const primary = body.primary ?? (body.mode === "serve" ? true : body.mode === "redirect" ? false : undefined);
        const added = domains.add(params.id, { hostname: body.hostname, ...(primary !== undefined ? { primary } : {}) });
        return json(added.created ? 201 : 200, added.view);
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/domains",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        return json(200, { domains: domainsAdmin().list(params.id) });
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/domains/batch",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const domains = domainsAdmin();
        const body = await readJsonObject(request, ["action", "hostnames"]);
        const action = body.action;
        if (action !== "verify" && action !== "remove") throw new ApiError(400, "invalid_request", "action must be verify or remove");
        const hostnames = batchItems(body, "hostnames", { caseInsensitive: true });
        const projectId = params.id;
        return runBatch(hostnames, async (hostname) => {
          if (action === "verify") await domains.verify(projectId, domainParam(hostname));
          else await domains.remove(projectId, domainParam(hostname));
        });
      },
      { parse: "none" },
    )

    .get(
      "/v1/projects/:id/domains/:hostname",
      ({ request, params }) => {
        authorizeProject(request, params.id);
        const domains = domainsAdmin();
        return json(200, domains.get(params.id, domainParam(params.hostname)));
      },
      { parse: "none" },
    )

    .post(
      "/v1/projects/:id/domains/:hostname/verify",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const domains = domainsAdmin();
        return json(200, await domains.verify(params.id, domainParam(params.hostname)));
      },
      { parse: "none" },
    )

    .patch(
      "/v1/projects/:id/domains/:hostname",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const domains = domainsAdmin();
        const hostname = domainParam(params.hostname);
        const body = await readJsonObject(request, ["mode", "primary"]);
        return json(200, domains.update(params.id, hostname, body));
      },
      { parse: "none" },
    )

    .delete(
      "/v1/projects/:id/domains/:hostname",
      async ({ request, params }) => {
        authorizeProject(request, params.id);
        const domains = domainsAdmin();
        await domains.remove(params.id, domainParam(params.hostname));
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      },
      { parse: "none" },
    )

    .get(
      "/v1/oauth/clients",
      ({ request }) => {
        authenticateOperator(request);
        return json(200, { clients: listClientViews(deps.oauth) });
      },
      { parse: "none" },
    )

    .post(
      "/v1/oauth/unlock",
      ({ request }) => {
        authenticateOperator(request);
        deps.unlockLogin();
        return json(200, { unlocked: true });
      },
      { parse: "none" },
    )

    .post(
      "/v1/oauth/clients/:id/revoke",
      ({ request, params }) => {
        authenticateOperator(request);
        if (deps.oauth.getClient(params.id) === undefined) {
          throw new ApiError(404, "client_not_found", "no such OAuth client");
        }
        const revoked = deps.oauth.revokeClient(params.id);
        return json(200, { clientId: params.id, revoked: true, alreadyRevoked: !revoked });
      },
      { parse: "none" },
    )

    .post(
      "/v1/oauth/grants/:id/revoke",
      ({ request, params }) => {
        authenticateOperator(request);
        if (deps.oauth.getGrant(params.id) === undefined) {
          throw new ApiError(404, "grant_not_found", "no such OAuth grant");
        }
        const revoked = deps.oauth.revokeGrant(params.id, "operator");
        return json(200, { grantId: params.id, revoked: true, alreadyRevoked: !revoked });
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
