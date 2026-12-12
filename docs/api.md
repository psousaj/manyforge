# REST API

Management API for the static artifact-only mode ([ADR 0007](adr/0007-static-artifact-only-mode.md)). It lives in `packages/server` (Elysia) and is versioned under `/v1`. It is the agent flow only: create project, upload a compiled artifact, preview, publish an exact digest, roll back. There is no dashboard, source build, SSR or dynamic route. The agent-side SDK and MCP server ([MCP and SDK](mcp.md)) are clients of this API and have no other path. Customer exposure remains unapproved.

Planned and not implemented: jobs and logs, domains, audit events, deployment records, pagination beyond release history, `Idempotency-Key`, correlation IDs, OpenAPI generation, project deletion and token revocation or rotation endpoints.

## Conventions

- All management routes are served on the management host only (see [Process and routing](#process-and-routing)). Bodies are JSON (`Content-Type: application/json`, at most 16 KiB, unknown fields rejected) except the artifact upload. A `Content-Length` that is not a decimal number is `400 invalid_request`; a number above the cap is `413`.
- `X-Forwarded-Host` and `X-Forwarded-Proto` are ignored: routing uses the request authority only, and every URL the API returns is built from the configured domains with `https://`. The forwarded headers feed exactly one thing: `X-Forwarded-For` selects the client address that ManyForge Auth rate limits on, and only when the connecting peer is in `MANYFORGE_TRUSTED_PROXIES` (see [ManyForge Auth](auth.md#routing)).
- Authentication: `Authorization: Bearer <token>`. Responses carry `Cache-Control: no-store`.
- Errors are `{"error": {"code", "message", "details"?}}` with fixed messages that never echo request data. Unknown routes are `404 not_found`.
- Timestamps are ISO-8601 strings; digests are 64 lowercase hex characters (the artifact digest from the manifest, see [Deployment lifecycle](deployment-lifecycle.md#artifact-store)).

## Tokens and authorization

A token is `mfk_` plus 256 random bits (base64url). It is shown once, when it is created; only its SHA-256 is stored (table `api_tokens`, migration 0004), and it is never logged by ManyForge itself except the one-time bootstrap print of the admin token to stdout. A token has one scope:

- `admin`: may create projects and may act on any existing project.
- project: may act only on its own project.

Order of checks on every route: missing, malformed, unknown or revoked token is `401 unauthorized` (`WWW-Authenticate: Bearer`); then a project token for another project, a malformed project id and an unknown project are all the same `404 project_not_found`, so project existence is not an oracle. A project token on `POST /v1/projects` is `403 forbidden`.

**Bootstrap.** When the process starts and no live admin token exists, it creates one and writes it once to stdout (`createAdminTokenIfNone`, atomic across processes); after that it prints nothing. If writing the token to stdout fails, the token just created is revoked and the start fails with the original error, so the next start bootstraps and shows a new one. Nothing recoverable is stored, so a lost admin token cannot be shown again: with no revocation endpoint yet, the operator revokes by setting `api_tokens.revoked_at` in SQLite, after which the next start bootstraps a new admin token. The alternative of reading a pre-computed hash from the environment was not chosen because it needs an out-of-band generation step. stdout may be captured by a service manager; treat that log as sensitive.

## Routes

| Route | Auth | Result |
| --- | --- | --- |
| `POST /v1/projects` | admin | `201 {id, token, createdAt, siteUrl}`. The project and its token are created in one transaction; `token` is returned only here. |
| `POST /v1/projects/:id/artifacts` | project/admin | Streaming artifact upload (below). `201 {digest, created: true, fileCount, totalBytes}`, or `200` with `created: false` when the identical artifact already exists. |
| `POST /v1/projects/:id/previews` | project/admin | Body `{digest, ttlSeconds}` (integer 1 to 604800). `201 {previewId, digest, url, accessUrl, expiresAt}`. `404 artifact_not_found` unless the artifact exists in this project. `accessUrl` carries a signed access token and is a credential until `expiresAt`; `previewId` is returned only here. |
| `DELETE /v1/projects/:id/previews/:previewId` | project/admin | `204`. Matches the preview within the project in the path and ignores expiry, so an expired preview can still be deleted, which withdraws its approval of the digest. `404 preview_not_found` for an unknown, already deleted or another project's preview. Works in the disabled mode. |
| `POST /v1/projects/:id/publish` | project/admin | Body `{digest, expectedCurrentDigest}`; `expectedCurrentDigest` is required (`null` for the first publish). `200 {digest, seq, changed, at, siteUrl}`. Publishes the exact stored digest; nothing is rebuilt. |
| `POST /v1/projects/:id/rollback` | project/admin | Body `{toDigest, expectedCurrentDigest}`. Same response as publish. |
| `GET /v1/projects/:id/releases` | project/admin | `200 {current, siteUrl, history}`: `current` is `{digest, seq, at}` or `null`; `history` is newest first (`seq`, `digest`, `action`, `at`, `previousDigest`). Optional `limit` (1 to 500, default 50) and `beforeSeq`. |
| `POST /v1/projects/:id/sources` | project/admin | Always `501 unsupported_in_static_mode`. |

Release errors map the `ReleaseStore` results: `409 stale_current` (`details.current` is the live digest or `null`), `409 digest_not_publishable` (the digest has no non-deleted preview in this project and was never published; a preview that merely expired still counts until it is deleted), `409 digest_not_published` (rollback target never published), `409 digest_not_retained`. A publish or rollback of the digest that is already live succeeds with `changed: false` even if `expectedCurrentDigest` is stale, so retries are safe. The artifact is looked up in the store before every publish, rollback and preview.

Other error codes: `400 invalid_request | invalid_json | invalid_upload | length_mismatch | truncated_body | trailing_bytes | upload_aborted`, `408 request_timeout | upload_timeout`, `411 length_required`, `413 payload_too_large | artifact_too_large`, `415 unsupported_media_type`, `422 invalid_manifest | artifact_invalid` (`details.reason` is the artifact store or manifest code), `429 too_many_uploads` (`Retry-After: 5`), `500 internal_error`, `503 static_mode_disabled` (see [Modes](#modes)).

## Artifact upload

`POST /v1/projects/:id/artifacts` is one bounded, streamed request. There is no archive format and nothing is unpacked, executed or decompressed. The body is not buffered: a file's bytes go chunk by chunk into the artifact store's private staging, which enforces each file's declared size and SHA-256.

```text
Content-Type:   application/vnd.manyforge.artifact.v1
Content-Length: 4 + N + sum(file sizes)          (required)
Body:           u32 big-endian N | N bytes of manifest JSON | file bytes back to back
```

The manifest is `{"version": 1, "entries": [{"path", "size", "sha256"}]}`. Files follow in the order of the manifest entries sorted by the UTF-8 bytes of `path`. `encodeArtifactUpload` in `packages/artifacts` builds this body for an in-memory set of files and returns the digest the server will confirm; the SDK streams the same format from a directory (`encodeUploadHead` is the shared prefix).

Why one request instead of manifest plus one `PUT` per file: the artifact store's `commit` takes the manifest and all files at once and publishes atomically, so per-file requests would need server-side staging, upload ids, expiry and cleanup. One streamed request needs none of that and keeps the bound simple. The files are positional, so "a file that is not in the manifest" cannot be expressed; the corresponding failures are `trailing_bytes` and `length_mismatch`.

Bounds, all fixed before any file byte is read or staged:

- The declared `Content-Length` must be present, at most the largest legal body for the admission limits, and exactly equal to the framed size computed from the manifest; otherwise `411`, `413` or `400 length_mismatch`. The HTTP listener also caps request bodies at that largest size.
- The manifest is buffered up to a size derived from `maxEntries` and `maxPathBytes`, and validated by the same parser the store uses (relative NFC paths, no traversal or control characters, no duplicates).
- A bytes-beyond-declared check runs after the last file is verified and before the store publishes, so a rejected upload is never visible.
- The whole upload has a deadline (default 300 s); reads race it, so a client that stops sending gets `408 upload_timeout` and frees its slot. Staging is removed on every failure (a crash can still leave residue, see the artifact store's known limits).
- At most 2 concurrent uploads per project and 8 in total (`429` beyond that).

Admission limits default to 5,000 files, 256 MiB total, 64 MiB per file and 512 bytes per path. They are code defaults (`DEFAULT_ARTIFACT_LIMITS`), not environment settings.

## Modes

`MANYFORGE_MODE=static-artifact-only` is the working mode. `MANYFORGE_MODE=disabled` is ADR 0007's off switch: the process still starts, both gateways keep serving existing previews and published sites, and rollback, release listing, preview deletion and project creation keep working. Anything that accepts new artifacts or new publications, that is artifact upload, preview creation and publish, returns `503 static_mode_disabled` after authentication and authorization (so an unauthenticated caller still gets 401 or 404). Publication pointers, release history and security gates are never reset by switching modes.

## Process and routing

`packages/server/src/main.ts` is the single entry point: `bun run --cwd packages/server start`, or from the repository root `bun run packages/server/src/main.ts`. One `Bun.serve` routes by the request authority only:

| Host | Handler |
| --- | --- |
| `<managementHost>` (exact, optional port) | management API |
| `<32 hex>.preview.<previewBaseDomain>` | preview gateway (signed token, then host-only cookie) |
| `prj-<uuid>.<siteBaseDomain>` | production gateway (public, unauthenticated artifact serving) |
| `/api/auth` and `/api/auth/*` on a site or preview host | ManyForge Auth through the gateway when it is configured, otherwise an empty `404` (see [ManyForge Auth](auth.md#routing)). The gateway filters the response there: only `__Secure-mf_auth.*` cookies are passed on. |
| anything else | empty `404` |

Configuration comes only from environment variables and is validated strictly; unknown `MANYFORGE_*` names are rejected, error messages name variables and never echo values.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_MODE` | Required, exactly `static-artifact-only` (the explicit opt-in required by ADR 0007) or `disabled` (see [Modes](#modes)). There is no default. |
| `MANYFORGE_DATA_ROOT` | Required. Normalized absolute path of an existing directory owned by the process user with mode `0700`. Holds `manyforge.db` and `store/` (the artifact store). |
| `MANYFORGE_MANAGEMENT_HOST` | Required. DNS name, no port or IP. |
| `MANYFORGE_PREVIEW_BASE_DOMAIN` | Required. Previews are served at `<id>.preview.<this>`. |
| `MANYFORGE_SITE_BASE_DOMAIN` | Required. Sites are served at `prj-<uuid>.<this>`. |
| `MANYFORGE_PREVIEW_SECRET` | Required. Hex, at least 32 bytes (64 characters), for preview tokens and cookies. |
| `MANYFORGE_LISTEN_PORT` | Required, 1 to 65535. |
| `MANYFORGE_LISTEN_ADDRESS` | Optional IP literal. Defaults to `127.0.0.1`; it is never a wildcard unless the operator sets one. |
| `MANYFORGE_AUTH_DATABASE_URL`, `MANYFORGE_AUTH_KEY`, `MANYFORGE_TRUSTED_PROXIES` | Optional, enable and configure ManyForge Auth; all-or-nothing, validated at startup. See [ManyForge Auth](auth.md#configuration). |

Startup rejects overlapping domains with the existing gateway guards (management host equal to, under or above the preview domain; site base equal to, above or under the preview base or the management host). The URLs handed out are always `https://` with no port, because TLS is terminated outside this process (a reverse proxy, later Caddy); the preview cookie is `Secure`. **Domain separation is partial.** The startup guard compares the configured names only; it has no Public Suffix List, so it cannot tell whether two names share a registrable domain, and it adds no heuristic for that. As ADR 0007 requires, the operator must give previews a dedicated registrable domain (ideally one on the Public Suffix List) that is not shared with the management host or the sites, so tenant pages cannot set cookies on each other or on management. The guard only refuses the overlaps it can see by name (equal, ancestor or descendant). The process opens the SQLite database, applies migrations, binds the socket and only then bootstraps the admin token.
