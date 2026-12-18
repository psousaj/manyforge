# REST API

Management API for the static artifact-only mode ([ADR 0007](adr/0007-static-artifact-only-mode.md)). It lives in `packages/server` (Elysia) and is versioned under `/v1`. It is the agent flow only: create project, upload a compiled artifact, preview, publish an exact digest, roll back, and optionally configure the project's [ManyForge Auth](auth.md). The operator dashboard authenticates through a [session cookie](#dashboard-session) and uses these same routes. The agent-side SDK and MCP server ([MCP and SDK](mcp.md)) are clients of this API and have no other path. Customer exposure remains unapproved.

Planned and not implemented: jobs, audit events, deployment records, pagination beyond release history and the project list, `Idempotency-Key`, correlation IDs, OpenAPI generation and token revocation or rotation endpoints (a project's tokens are revoked as part of [project deletion](#project-deletion)).

**Project deletion tombstones the project row.** Every history table (`api_tokens`, `oauth_grants`, `previews`, `release_history`, `runtime_instances`, ...) references `projects (id) ON DELETE RESTRICT` and is append-only, so the `projects` row is never removed: migration `0025_project_deletion` adds the one-way marks `deleting_at` and `deleted_at` instead (see [Project deletion](#project-deletion)).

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

**Operator dashboard session (cookie).** The operator dashboard is served by ManyForge on the management host and authenticates with a cookie instead of a bearer token. A request that carries **no `Authorization` header at all** and a live dashboard session is treated as the **admin operator credential**, through the very same authorization code as an `mfk_` admin token (no route knows about cookies and there is no bypass); it therefore also reaches the operator-only routes (project deletion, `/v1/oauth/...`, `unlock`, database deletion and quota). It is accepted only for a same-origin request from the dashboard: **both** `Origin` equal to `https://<management host>` (or, where a browser sends no `Origin` on a same-origin `GET` or `HEAD`, `Sec-Fetch-Site: same-origin`; never for a method that changes state) **and** the header `X-ManyForge-Dashboard: 1`, for every method including `GET`; otherwise the cookie is ignored and the answer is the anonymous `401 unauthorized`. A request with an `Authorization` header is judged by that header alone (a bad bearer is `401` even with a valid cookie), and `/mcp` never reads the cookie. See [Dashboard session](#dashboard-session).

Order of checks on every route: missing, malformed, unknown or revoked token is `401 unauthorized` (`WWW-Authenticate: Bearer`); then a project token for another project, a malformed project id and an unknown project are all the same `404 project_not_found`, so project existence is not an oracle. A project token on `POST /v1/projects` is `403 forbidden`. The `/v1/oauth/...` routes are for the operator: an admin `mfk_` token and nothing else (a project token is `403`; an OAuth access token, being no API token, is `401`). `mfi_` is a prefix reserved for credentials that exist only inside the process, for the remote MCP endpoint's own calls; one arriving over the network is always `401`.

**Bootstrap.** When the process starts and no live admin token exists, it creates one and writes it once to stdout (`createAdminTokenIfNone`, atomic across processes); after that it prints nothing. If writing the token to stdout fails, the token just created is revoked and the start fails with the original error, so the next start bootstraps and shows a new one. Nothing recoverable is stored, so a lost admin token cannot be shown again: with no revocation endpoint yet, the operator revokes by setting `api_tokens.revoked_at` in SQLite, after which the next start bootstraps a new admin token. The alternative of reading a pre-computed hash from the environment was not chosen because it needs an out-of-band generation step. stdout may be captured by a service manager; treat that log as sensitive.

## Dashboard session

`/dashboard/api/session`, on the management host, exists only when the operator password (`MANYFORGE_OPERATOR_PASSWORD`, hashed at startup, or its hash in `MANYFORGE_OPERATOR_PASSWORD_HASH`; the same credential the [OAuth consent page](mcp.md) uses) is configured; with neither set (empty counts as unset) the path is `404 not_found`. Responses are `no-store` with fixed messages.

| Request | Result |
| --- | --- |
| `POST` `{"password": "<operator password>"}` | `200 {"operator": true, "expiresAt": "<iso>"}` and `Set-Cookie: __Host-mf_dash=<256 random bits, base64url>; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=...`. `401 invalid_credentials` for a wrong password; `429 login_locked` (with `Retry-After`) while the client's network is locked out; `429 rate_limited` above 20 attempts per client address (100 overall) per 15 minutes; `403 forbidden` without the same-origin proof; `400`/`413`/`415` for a malformed body. |
| `GET` | `200 {"operator": true, "expiresAt": "<iso>"}` for a live session; `401 unauthorized` otherwise (also without the same-origin proof). |
| `DELETE` | Revokes the session and clears the cookie: `204`, idempotent. `403 forbidden` without the same-origin proof. |

- **One password guard, not two.** The login uses the same `OperatorLogin` as the OAuth consent page: one password verification at a time (a full queue is `503 busy`), the same failure counting per address bucket (/24 for IPv4, /48 for IPv6), the same lockout (5 wrong passwords in 15 minutes, then 15 minutes, 30, 60, ... up to 24 hours), the same global failure ceiling and the same audit log (`login_failed`, `dashboard_login`, `dashboard_logout`, `unlock`). Wrong passwords on either door lock both, and `POST /v1/oauth/unlock` (or the CLI unlock) clears both. A locked login answers `429` here (the consent page shows its own page).
- **Storage.** Sessions are rows of `dashboard_sessions` (migration `0030_dashboard_sessions`): only the SHA-256 of the cookie value is stored, so sessions survive a restart and a database read is not a credential. A session lasts at most **12 hours** from login (no idle extension), ends at logout, and at most **10** are live at once (the oldest is revoked when an eleventh logs in). Expired and revoked rows are pruned on login.
- **Origin and port.** `Origin` is compared exactly with `https://<management host>` (lower case, no trailing slash, no port). Browsers omit the default port, so the dashboard works only with the management host on the **default HTTPS port (443)**; an `Origin` with a port, a trailing slash or other letter case is refused.
- **Order of checks on login.** The same-origin proof is checked first (`403` without it, before any limiter or lockout is touched), then the per-address and global attempt limits, then the lockout, then the password. The lockout is re-read inside the serialized password check, so a correct password that waited behind the failure that locked the bucket is refused with `429 login_locked`.
- **CSRF.** `SameSite=Strict` is the first wall. The second is the same-origin proof every cookie-authenticated request must carry (see [Tokens and authorization](#tokens-and-authorization)); a cross-site form or `fetch` cannot set `X-ManyForge-Dashboard` without a CORS preflight, which this server never allows.

## Dashboard files

The operator dashboard (Vue + Vite, `packages/dashboard`) is served by the same process, on the **management host only**, from `/dashboard/`. It exists exactly when the session API above does (it needs `MANYFORGE_OPERATOR_PASSWORD` or `MANYFORGE_OPERATOR_PASSWORD_HASH`); without one, `/dashboard/*` is `404`. Only `GET` and `HEAD` are answered (`405` with `Allow: GET, HEAD` otherwise). Every response, errors and redirects included, carries the security headers below.

| Path | Result |
| --- | --- |
| `/dashboard` | `308` to `/dashboard/` (query kept). |
| `/dashboard/assets/<hashed file>` | The build's file, `Cache-Control: public, max-age=31536000, immutable`, `ETag`, `304` on `If-None-Match`. An unknown name is `404` (never `index.html`, which would break module loading and be cached for a year). |
| `/dashboard/favicon.svg` and other root files of the build | `Cache-Control: public, no-cache` with an `ETag`. |
| any other `/dashboard/*` | `index.html`, `Cache-Control: no-store`: the single-page app's own routes (`/dashboard/login`, `/dashboard/projetos/prj_.../releases`), including deeper routes whose segments contain a dot (a hostname). Only a top-level name that looks like a file (`/dashboard/missing.js`) and is not in the build is `404`. |
| `/dashboard/api` and `/dashboard/api/*` | Not a static path: the session API above. Any other path under it is that API's `404` JSON, never `index.html`. |

- **Nothing from the request reaches the filesystem.** The build is read once at startup into memory and requests are answered from a map keyed by build-relative name, so a traversal (`..`, encoded `%2e%2e`, `%2f`, `%5c`, NUL), a dotfile or a symlink cannot serve anything that was not loaded. The loader itself refuses symlinks, special files, dotfiles, unknown file types, more than one directory level (`assets/`) and oversized builds, at startup.
- **Where the files come from.** The compiled executable and the Docker image carry the build embedded in the single file (the Dockerfile builds `packages/dashboard` and `embed-dashboard-main.ts` generates one `with { type: "file" }` import per file). A run from source serves `packages/dashboard/dist` (`bun run --cwd packages/dashboard build`). Without a build the server still starts and answers `503 dashboard_unavailable` under `/dashboard/`; the REST and MCP interfaces are unaffected.
- **Security headers on every dashboard response:** `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` (no `'unsafe-inline'`, no `'unsafe-eval'`: the build needs neither, which the end-to-end test enforces by failing on any CSP violation), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin` and a `Permissions-Policy` that turns off camera, microphone, geolocation, payment and USB. The public documentation site (`/docs`) already has its own, stricter policy (`default-src 'none'; style-src 'self'; ...`).

## Routes

| Route | Auth | Result |
| --- | --- | --- |
| `POST /v1/projects` | admin | Optional body `{group?, name?}` (a [project group](#project-groups) and a [display name](#project-names); no body is the same as none). `201 {id, token, createdAt, siteUrl, group, name}` (`group` and `name` are `null` without one). The project and its token are created in one transaction; `token` is returned only here. `400 invalid_request` for a malformed `group` or `name`. |
| `GET /v1/projects` | admin/project | The operator's overview: `200 {projects: [{id, name, group, createdAt, siteUrl, live}], nextCursor}`, newest first. `live` is what production serves now, `{digest, seq, at}`, or `null` until something is published. An **admin** credential lists every live project; a **project token** lists exactly its own project (never another, nothing about their number). A project that is being deleted or is deleted (a tombstone) is never listed. Paginated: `limit` 1 to 200 (default 100) and `cursor` (the `nextCursor` of the previous page, `null` on the last page); a malformed `limit` or `cursor` is `400 invalid_request`. |
| `PATCH /v1/projects/:id` | admin | Body `{"group"?: "<slug>" \| null, "name"?: "<name>" \| null}`, at least one: sets, changes or clears the project's [group](#project-groups) and/or [display name](#project-names); both change together or not at all. `200 {id, group, name}`. Authorized like `POST /v1/projects` (a project token is `403 forbidden`); `404 project_not_found` for an unknown, deleted or being-deleted project; `400 invalid_request` for an empty body, a malformed `group` or `name` or any other field. |
| `DELETE /v1/projects/:id` | admin | **Destructive and irreversible.** Deletes the whole project. Body `{"confirm": "<the project id>"}`. `204`; `400 confirmation_required`; `404 project_not_found`; `502 project_deletion_failed`; `504 project_deletion_timeout`. See [Project deletion](#project-deletion). |
| `POST /v1/projects/:id/artifacts` | project/admin | Streaming artifact upload (below). `201 {digest, created: true, fileCount, totalBytes, runtime}`, or `200` with `created: false` when the identical artifact already exists. `runtime` is `null` for a static artifact and the [runtime summary](#dynamic-artifacts-and-the-runtime-descriptor) of a dynamic one. |
| `GET /v1/projects/:id/env` | project/admin | `200 {scopes: [{scope, revision, updatedAt, names}]}` for `preview` and `production`. Names only: never a value, a length or a fingerprint. See [Environment values](#environment-values). |
| `PATCH /v1/projects/:id/env` | project/admin | Body `{scope, set?, unset?, expectedRevision?, apply?}` (`scope` is `preview`, `production` or `both`). One new revision per affected scope. `200 {updated, scopes}`; with [dynamic hosting](#dynamic-hosting-rest) also `rollout`. See [Environment values](#environment-values) and [Dynamic hosting](#dynamic-hosting-rest). |
| `POST /v1/projects/:id/previews` | project/admin | Body `{digest, ttlSeconds, slug?}` (integer 1 to 604800). Optional slug: 1–40 lowercase letters, digits and single hyphens; platform names and generated-id shapes are reserved. A slug is permanently reserved to its first project; that project may reuse it after deletion/expiry, including for the same digest. Cross-project reuse and historically ambiguous ownership return `409 preview_slug_taken` (ambiguous historical slugs are quarantined; choose another address). `201 {previewId, digest, url, accessUrl, expiresAt}`. `404 artifact_not_found` unless the artifact exists in this project; `422 preview_slug_invalid | preview_slug_reserved`. `previewId` is the slug when supplied, otherwise a random 12-character id. `accessUrl` uses a reusable `?k=` access code bound to this immutable preview generation, project and digest; it is a credential until `expiresAt` and can be revoked without deleting the preview. Reopening a replacement preview requires its newly issued link; old slug cookies are not grandfathered. Legacy signed tokens/cookies remain compatible for generated random preview ids. With dynamic hosting the answer also has `instance: {state}` and the preview starts its own instance ([Dynamic hosting](#dynamic-hosting-rest)). |
| `DELETE /v1/projects/:id/previews/:previewId` | project/admin | `204`. Matches the preview within the project in the path and ignores expiry, so an expired preview can still be deleted, which withdraws its approval of the digest. `404 preview_not_found` for an unknown, already deleted or another project's preview. Works in the disabled mode. |
| `GET /v1/projects/:id/previews` | project/admin | The project's live previews (not deleted, not expired), newest first: `200 {previews: [{previewId, digest, createdAt, expiresAt, url, instance: {state}}]}`, at most `limit` (1 to 200, default 100). Authorized like every project route (a project token for another project, a malformed or unknown project: `404 project_not_found`). **No `accessUrl`**: it is a credential and a listing must not mint one per row; `GET .../previews/:previewId` mints a fresh one. A preview created before migration `0029` whose generated id was never stored has `previewId`, `url` and `instance` `null` (it cannot be addressed and expires within seven days; an agent-chosen slug is always known). |
| `GET /v1/projects/:id/previews/:previewId` | project/admin | `200 {previewId, digest, url, accessUrl, expiresAt, instance: {state}}`. `accessUrl` is minted fresh (a reusable credential until `expiresAt`). `404 preview_not_found` for an unknown, expired, deleted or another project's preview. |
| `POST /v1/projects/:id/previews/:previewId/revoke-access` | project/admin | `200 {previewId, revoked: true}`. Idempotently invalidates every access code already issued for that live preview; does not delete it or withdraw its approval. `404 preview_not_found` for an unknown, expired, deleted or another project's preview. |
| `POST /v1/projects/:id/previews/:previewId/restart` | project/admin | Brings back a paused or failed dynamic preview. `202 {previewId, instance: {state: "starting"}}`, or `200` when it already runs. `404 preview_not_found`, `409 env_incomplete`, `503 runtime_capacity | runtime_unavailable`. Refused while the mode is `disabled`. |
| `POST /v1/projects/:id/publish` | project/admin | Body `{digest, expectedCurrentDigest, direct?}`; `expectedCurrentDigest` is required (`null` for the first publish); `direct` is an optional boolean, default `false` (any other type is `400 invalid_request`), see [Direct publish](#direct-publish-no-preview). `200 {digest, seq, changed, at, siteUrl}`. Publishes the exact stored digest; nothing is rebuilt. **The project's first publish also stops its previews and empties its app database, once and irreversibly** ([details](#the-first-publish-empties-the-app-database)); `503 app_database_reset_failed` when that failed (nothing went live; publish again). With dynamic hosting, `200` also has `rolloutId`, and the call can answer `202 {rolloutId, state}` ([Dynamic hosting](#dynamic-hosting-rest)). Publishing the digest that is **already live** is idempotent: `200` at once with `changed: false` and `rolloutId: null`, whatever `expectedCurrentDigest` says, with no rollout and no new instance, and it is never `409 rollout_in_progress` (see [Dynamic hosting](#dynamic-hosting-rest)). `200` may carry `cleanupPending: true` (same section). |
| `POST /v1/projects/:id/rollback` | project/admin | Body `{toDigest, expectedCurrentDigest}`. Same response as publish, including `cleanupPending: true`. Health-gated like publish for a dynamic artifact; same `200`, `202` and errors. |
| `GET /v1/projects/:id/releases` | project/admin | `200 {current, siteUrl, history}`: `current` is `{digest, seq, at}` or `null`; `history` is newest first (`seq`, `digest`, `action`, `at`, `previousDigest`, `source`: `preview` or `direct`). Optional `limit` (1 to 500, default 50) and `beforeSeq`. |
| `GET /v1/projects/:id/rollouts/:rolloutId` | project/admin | `200 {rolloutId, kind, state, fromDigest, targetDigest, envRevision, failureReason, createdAt, updatedAt, events}`. `404 rollout_not_found` for an unknown or another project's rollout. |
| `GET /v1/projects/:id/runtime` | project/admin | `200 {group, egress, production, lastRollout, instances}` (plus `databases`): what runs; `group` is the project's [group](#project-groups) or `null`. See [Dynamic hosting](#dynamic-hosting-rest). |
| `GET /v1/projects/:id/logs` | project/admin | `?target=production\|preview:<id>&tail=1..1000&since=<ISO 8601>`. `<id>` accepts a legacy 32-hex id, 12-character id or slug. `200 {target, source, instanceId, truncated, untrusted: true, lines}`: redacted tenant output, at most 64 KiB. |
| `GET /v1/runtime` | admin | `200 {reconciled, capacity, host, instances, unfinishedRollouts, groups}`: the whole server; each instance and unfinished rollout carries its project's `group` (or `null`) and `groups` sums every [project group](#project-groups). `403 forbidden` for a project token. |
| `GET /v1/projects/:id/auth` | project/admin | `200` [auth configuration](#manyforge-auth-configuration). Read-only; never creates state. |
| `PUT /v1/projects/:id/auth` | project/admin | Body `{enabled}` (boolean). `true` provisions the project's auth (below) and answers `200` with the configuration; `false` turns it off. |
| `PUT /v1/projects/:id/auth/providers/:provider` | project/admin | `:provider` is `google` or `github` (else `404 provider_not_found`). Body `{clientId, clientSecret, enabled?}` (`enabled` defaults to `true`). `200` with the configuration. `409 auth_not_enabled` unless auth is enabled. |
| `DELETE /v1/projects/:id/auth/providers/:provider` | project/admin | `204`. Idempotent: removing a provider that is not configured is also `204`. |
| `POST /v1/projects/:id/database` | project/admin | Idempotent. Provisions the project's one database (`mfp_<h>`; previews and production share it) synchronously with a 30 s deadline, and answers `200` with [the database](#per-project-app-databases). `409 env_name_conflict`, `409 app_database_capacity`, `502 app_database_provisioning_failed`, `504 app_database_provisioning_timeout`, `503 app_database_unavailable`. |
| `GET /v1/projects/:id/database` | project/admin | `200` with [the database](#per-project-app-databases). Read-only. |
| `POST /v1/projects/:id/database/quota` | admin | Body `{quotaBytes}`. Changes the storage quota; raising it above the measured size is the only way to lift a quota suspension. `200` with [the database](#per-project-app-databases). `409 app_database_capacity`. |
| `DELETE /v1/projects/:id/database` | admin | **Destructive.** Drops the database and its role. `204`; `404` when there is none; `504 app_database_provisioning_timeout` (repeat to finish). |
| `POST /v1/projects/:id/domains` | project/admin | Body `{hostname, mode?, primary?}`. `201` with the new [custom domain](#custom-domains) (`pending_verification`), or `200` with the existing one when the project already holds that name. `422 invalid_hostname | reserved_hostname`, `409 domain_taken | primary_exists`, `429 domain_limit`, `503 domains_unavailable`. |
| `GET /v1/projects/:id/domains` | project/admin | `200 {domains: [...]}`: every domain of the project that is not removed. |
| `GET /v1/projects/:id/domains/:hostname` | project/admin | `200` one domain. `404 domain_not_found`. |
| `POST /v1/projects/:id/domains/:hostname/verify` | project/admin | Checks the TXT proof (pending) or the provider (verifying, active) now and returns the domain. Never fails because DNS or the provider is down. |
| `PATCH /v1/projects/:id/domains/:hostname` | project/admin | Body `{mode?, primary?}`. `{primary: true}` promotes an **active** domain and turns the old primary into a redirect (`409 domain_not_active`); the primary cannot be demoted (`409 primary_required`). |
| `DELETE /v1/projects/:id/domains/:hostname` | project/admin | `204`. The domain stops serving at once; its provider hostname is deleted (retried by the reconciler until the provider confirms). `409 primary_in_use` while the primary has siblings. |
| `GET /v1/oauth/clients` | operator | `200 {clients}`: every OAuth client of the remote MCP endpoint (`clientId`, `clientName`, `authMethod`, `redirectUris`, `createdAt`, `approvedAt`, `lastUsedAt`, `revokedAt`) with its live `grants` (`id`, `scope`, `resource`, `createdAt`, `expiresAt`). Never a secret, hash or token. |
| `POST /v1/oauth/clients/:id/revoke` | operator | `200 {clientId, revoked: true, alreadyRevoked}`. Revokes the client and every grant it holds (terminal). `404 client_not_found`. |
| `POST /v1/oauth/unlock` | operator | `200 {unlocked: true}`. Clears the OAuth login lockout (every address bucket and the global ceiling); an `unlock` row is appended to the audit log, which the server replays at startup. |
| `POST /v1/oauth/grants/:id/revoke` | operator | `200 {grantId, revoked: true, alreadyRevoked}`. Revokes one grant (its access and refresh tokens). `404 grant_not_found`. |
| `POST /v1/projects/:id/sources` | project/admin | Always `501 unsupported_in_static_mode`. |

Release errors map the `ReleaseStore` results: `409 stale_current` (`details.current` is the live digest or `null`), `409 digest_not_publishable` (the digest has no non-deleted preview in this project and was never published, and `direct` was not set; a preview that merely expired still counts until it is deleted), `409 digest_not_published` (rollback target never published), `409 digest_not_retained`. A publish or rollback of the digest that is already live succeeds with `changed: false` even if `expectedCurrentDigest` is stale, so retries are safe. The artifact is looked up in the store before every publish, rollback and preview.

### Project groups

A project may carry one optional **group**: a label that identifies several separate projects together (for example `clinicare-api`, `clinicare-web` and `clinicare-landing` in the group `clinicare`) so their resource use can be read as one number. **It is only a label.** Grouped projects stay fully independent: they share no routing, publishing, environment, database, domain or permission, and a project token still reaches only its own project. (A multi-service project is a different, larger idea; see issue #23. It is not this.)

- **Shape.** `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`: 1 to 40 lowercase letters, digits and hyphens, not starting or ending with a hyphen. Stored in `projects.group_label` (migration `0027_project_group`, nullable; a project created before it has none). A project is in at most one group; there is no group object, so a group exists while at least one project carries its name.
- **Set it** at creation (`POST /v1/projects` with `{"group": "clinicare"}`) or later with `PATCH /v1/projects/:id` and `{"group": "clinicare"}` (change) or `{"group": null}` (clear). Both are operator/admin only, exactly like creating a project: an admin token, or on the remote MCP endpoint a full-access grant; a project token or a one-project grant is `403 forbidden`. A malformed value (wrong type, upper case, too long, a leading or trailing hyphen, an empty string) is `400 invalid_request` with a fixed message and nothing changes. A deleted or being-deleted project is `404 project_not_found`, like every other route.
- **Read it** where a project is described: `group` (a string or `null`, always present) on `GET /v1/projects/:id/runtime`, on the creation and `PATCH` answers, and on every instance and unfinished rollout of the admin `GET /v1/runtime`. There is no project listing route.
- **Usage.** The admin `GET /v1/runtime` adds `groups`, sorted by `group`: `[{group, projectIds, instances, memoryMiB}]`. `projectIds` lists every project of the group that is not fully deleted (a static-only project, which has no instance, is listed and adds nothing), `instances` counts the group's instances that hold a guest VM right now (every state the supervisor keeps one in, which is what `capacity.instances.used` counts for them) and `memoryMiB` is the sum of those guests' own memory: each instance at the size it was admitted with (its release's declared `memoryMiB` or the operator's default), the figure admission charges against `capacity.memoryMiB`. Ungrouped projects are not summarised. A project that is still being deleted stays counted until its instances are gone; a guest whose destruction the runtime has not yet confirmed (`cleanupPending`) is no longer an instance and is not in these numbers, although `capacity` still counts it.

### Project names

A project may carry one optional display **name** for people and the operator dashboard. It is a label: not unique, never used to address the project, and it grants nothing.

- **Shape.** The server trims it, then it must be 1 to 64 characters (Unicode code points) with no control, format, surrogate or line/paragraph-separator characters. Stored in `projects.name` (migration `0028_project_name`, nullable).
- **Set it** at creation (`POST /v1/projects` with `{"name": "Clínica Vida"}`) or later with `PATCH /v1/projects/:id` (`{"name": "..."}` to change, `{"name": null}` to clear). Operator/admin only, like the group. A malformed value (wrong type, empty or blank after trimming, too long, control characters) is `400 invalid_request` with a fixed message and nothing changes.
- **Read it** as `name` (a string or `null`, always present) on the creation and `PATCH` answers and on `GET /v1/projects`.

### Direct publish (no preview)

The normal flow is preview, owner approval, `publish` (above). `publish` also accepts `"direct": true` (owner decision, [ADR 0007](adr/0007-static-artifact-only-mode.md) amendment), which skips **only** the requirement that the digest has a live preview, so a static or dynamic artifact can go straight to production. Use it only when the owner or customer explicitly asked for that, or for an operator hotfix; the agent guide says the same.

- Only the preview rule is relaxed. The artifact must still exist in this project's store (`404 artifact_not_found` for an unknown digest or one uploaded to another project, with or without `direct`), `expectedCurrentDigest` is still enforced (`409 stale_current`), authorization is the same, and a digest published before is still subject to retention.
- A dynamic artifact still goes through the full rollout: environment completeness (`409 env_incomplete`), a candidate beside the live release, the health gate (`409 health_check_failed`, the pointer does not move), the 45 s wait and `202`.
- Without the flag (or with `false`) nothing changes: a digest with no live preview that was never published is `409 digest_not_publishable`.
- The release history records it: each entry of `GET .../releases` has `source`, `direct` when the preview requirement was actually skipped (a `direct` publish of a digest that did have a preview is recorded `preview`), `preview` otherwise, including rollbacks and every entry from before the column existed (migration `0016_release_source`, append-only). `rollback` is unchanged: it targets only digests already in the history, whichever way they went live.

Dynamic hosting errors: `409 health_check_failed` (`details: {rolloutId, reason}`), `409 env_incomplete` (`details.missing`), `409 rollout_in_progress`, `404 rollout_not_found`, `503 runtime_capacity` (`details.reason`, `Retry-After: 30`), `429 too_many_previews` (a project may start 10 dynamic previews per 10 minutes; `details.retryAfterSeconds`, `Retry-After`) and `503 runtime_unavailable`, see [Dynamic hosting](#dynamic-hosting-rest).

Environment errors: `409 env_revision_conflict` (`details: {scope, current}`), `422 invalid_env` (`details.reason`: `invalid-name`, `reserved-name` or `invalid-value`) and `422 env_limit_exceeded` (`details.scope`), see [Environment values](#environment-values).

Domain errors: `422 invalid_hostname | reserved_hostname`, `409 domain_taken | primary_exists | primary_in_use | primary_required | domain_not_active`, `404 domain_not_found`, `429 domain_limit` (`details.scope`) and `503 domains_unavailable`, see [Custom domains](#custom-domains).

Other error codes: `400 invalid_request | invalid_json | invalid_upload | length_mismatch | truncated_body | trailing_bytes | upload_aborted`, `408 request_timeout | upload_timeout`, `411 length_required`, `413 payload_too_large | artifact_too_large`, `415 unsupported_media_type`, `422 invalid_manifest | artifact_invalid | runtime_descriptor_invalid | dynamic_hosting_disabled` (`details.reason` is the artifact store or manifest code; for `runtime_descriptor_invalid` `details` is `{field, reason}`, see [Dynamic artifacts](#dynamic-artifacts-and-the-runtime-descriptor)), `429 too_many_uploads` (`Retry-After: 5`), `500 internal_error`, `503 static_mode_disabled | storage_unavailable | env_unavailable` (see [Modes](#modes); `storage_unavailable` carries `Retry-After: 10` and means object storage, [ADR 0011](adr/0011-artifact-blobs-in-s3-compatible-object-storage.md), could not be reached in time or an object failed verification: nothing was half-written, retry).

## ManyForge Auth configuration

The four `/auth` routes configure the project's [ManyForge Auth](auth.md) ([ADR 0008](adr/0008-project-auth-and-data-baas.md)). They are authorized like every other project route (401, then the non-oracle 404), and a project id that is not the canonical `prj_<uuid>` form is the same `404 project_not_found` (only those ids have a site host). `MANYFORGE_MODE=disabled` does **not** block them: that switch is about accepting artifacts and publications, and ManyForge Auth is configuration of an existing project (see [Modes](#modes)). A server without `MANYFORGE_AUTH_DATABASE_URL`/`MANYFORGE_AUTH_KEY` answers every auth route `503 auth_unavailable` (after authentication and authorization).

The configuration, returned by every route except `DELETE`, never holds a secret:

```json
{
  "enabled": true,
  "state": "ready",
  "emailPassword": { "enabled": true },
  "providers": [{ "id": "google", "enabled": true, "clientId": "123.apps.googleusercontent.com" }],
  "authUrl": "https://prj-<uuid>.<siteBaseDomain>/api/auth",
  "callbackUrls": {
    "google": "https://prj-<uuid>.<siteBaseDomain>/api/auth/callback/google",
    "github": "https://prj-<uuid>.<siteBaseDomain>/api/auth/callback/github"
  }
}
```

`state` is `disabled` (never enabled, or turned off), `provisioning`, `ready` or `failed`; a `failed` row adds `failureReason`, a fixed code such as `database_failed`. `callbackUrls` are the redirect URIs to register with each provider; providers work on the site host only.

- **Enable** (`PUT .../auth {"enabled": true}`) runs the provisioner synchronously with a deadline (30 s) and is idempotent and safe to repeat or run concurrently: it creates the project's isolated database and roles once and converges a partial state. Re-enabling a project that was disabled turns it back on with the same database, secrets and users. Failures: `502 auth_provisioning_failed` with `details.reason` set to the fixed provisioning code only (`postgres_unreachable`, `database_failed`, `migration_failed`, `preexisting_state_unsafe`, `admin_role_unsafe`, `postgres_unsupported`, ...; never a PostgreSQL message, host or credential; the same code is in `failureReason` when it was recorded); `504 auth_provisioning_timeout` (`Retry-After: 5`) when the deadline passed, which means provisioning is still running and repeating the same request waits for it; `409 auth_conflict` when another request disabled auth in the meantime (if the row is enabled again by then, the enable drives it once more instead). Clients should wait longer than 30 s for this call; the SDK does (45 s).
- **Disable** (`{"enabled": false}`) first waits, bounded by the same 30 s, for an enable of the same project that has not created its row yet (otherwise that enable would create the row *enabled* after the disable and the disable would be lost; `504 auth_provisioning_timeout` if it does not finish in time, changing nothing). Once the row exists it needs no wait. It then sets `enabled` to false, drops nothing (no database, role or user) and bumps `config_version`; the gateway answers `/api/auth/*` with an empty `404` from then on and the running instance and its connection pool are retired. Disabling a project that never had auth creates nothing. Disabling stops all sign-in and session checks for the site.
- **Providers.** `clientId` is 1 to 256 and `clientSecret` 1 to 512 printable ASCII characters without spaces. The secret is write-only: it is sealed with AES-256-GCM under the provider-specific AAD (`project_auth_providers.client_secret_enc:<provider>`) before it is stored, is never returned, logged or echoed (validation errors have fixed messages), and replacing it overwrites the old one. Every set or remove bumps `config_version`, so the project's running instance is rebuilt with the new providers on its next request.

Error codes added: `404 provider_not_found`, `409 auth_not_enabled | auth_conflict`, `502 auth_provisioning_failed`, `503 auth_unavailable`, `504 auth_provisioning_timeout`.

## Per-project app databases

A project's dynamic workload (Astro SSR, Elysia) can get, on request, one PostgreSQL database ([ADR 0014](adr/0014-app-databases.md), [app databases](app-databases.md)): `mfp_<h>` (`<h>` is the project's uuid without dashes), used by previews and by production alike. The workload reads `DATABASE_URL`; it is the only thing it is given, and the **password is never returned** by any route, error, log or MCP output. The create and read routes are authorized like every other project route (401, then the non-oracle 404 for a foreign, unknown or non-canonical project id); a server without `MANYFORGE_APP_DATABASE_ADDRESS` answers them `503 app_database_unavailable`.

The body of `GET` and of `POST` is `{production}` (the one database; previews use it too), `null` when the project has none, else:

```json
{
  "name": "mfp_<h>",
  "state": "ready",
  "url": "postgres://mfp_<h>:****@<gate>:5432/mfp_<h>?sslmode=disable",
  "sizeBytes": null,
  "measurementStale": true,
  "quotaBytes": 1073741824,
  "quotaWarning": false,
  "connectionLimit": 5,
  "envName": "DATABASE_URL"
}
```

`state` is the provisioning lifecycle: `provisioning`, `ready`, `failed` or `suspended` (over quota; an operator must raise it). Suspension is never lifted by the server itself: an operator raises the quota. `url` is redacted: the password is `****`. `sizeBytes` is the size the quota watcher last measured (null until it runs); `measurementStale` is true when no measurement exists or the measurement is older than ten minutes, and the server emits an alert when a database cannot be measured. `quotaWarning` becomes true at 80% of the quota.

- **Create** (`POST`) is idempotent and safe to repeat or run concurrently: a partial state is converged. `DATABASE_URL` is reserved for the managed connection string: a project that already set it itself gets `409 env_name_conflict` (unset it first), and the environment API refuses to set or unset it while a database exists (`409 env_name_managed`). Creation is refused when allocating the quota would exceed the 10 GiB total or the data-volume free-space floor (`409 app_database_capacity`). Failures: `502 app_database_provisioning_failed` with `details.reason` a fixed code, `504 app_database_provisioning_timeout` (`Retry-After: 5`, the run continues and repeating the request waits for it), `503 app_database_unavailable`.
- **Change quota** (operator only, `POST /v1/projects/:id/database/quota`, `{ "quotaBytes": 2147483648 }`) changes the quota. It must be at least 1 MiB and the sum of configured quotas cannot exceed 10 GiB. A database over its quota is suspended by the watcher (`NOLOGIN`, sessions ended, an operator alert is logged) and **nothing resumes it automatically**: raising the quota above its measured size is the manual, operator-only step that does, after which the app is republished or restarted.
- **Delete** (operator only, `DELETE /v1/projects/:id/database`) is destructive: the database and its role are dropped and cannot be recovered. A repeat after a timeout finishes an interrupted drop. Deleting the whole project (which also drops the database) is [project deletion](#project-deletion).
- **There is no password rotation** and no preview database.

### The first publish empties the app database

Previews and production share the one database. On a project's **first publish** (it has never had a release), ManyForge stops the project's previews and **wipes the database before the production instance starts**: it is dropped and created again with the same name, owner role, password, isolation grants and settings, and production starts on the empty database (the app creates its schema at boot). Whatever previews wrote is gone. This is **destructive and happens once**: a later publish, a rollback, an environment apply, a recycle or a restart never touch the data, and rollback never wipes. "First" is derived from the release history, so a retry after a failure or crash before go-live wipes again and nothing wipes after go-live. A failed wipe fails the publish with `503 app_database_reset_failed` (`Retry-After: 5`, `details.rolloutId`): nothing went live, publish again. A preview created between the wipe and go-live can still write to the database; do not create previews while a first publish runs. Full description: [app databases](app-databases.md#the-first-publish-empties-the-database-once).

`GET /env` (and `list_env`) lists `managed: ["DATABASE_URL"]` on each env scope (production and preview) once the project has a database, so an agent knows the name exists without being able to set it.

Error codes added: `409 env_name_conflict | env_name_managed | app_database_capacity`, `502 app_database_provisioning_failed`, `503 app_database_unavailable | app_database_busy | app_database_reset_failed`, `504 app_database_provisioning_timeout`.

Project deletion adds `400 confirmation_required`, `502 project_deletion_failed` and `504 project_deletion_timeout` (see [Project deletion](#project-deletion)).

## Project deletion

`DELETE /v1/projects/:id` (operator only: an admin `mfk_` API token; a project token is `403 forbidden`, an OAuth access token is `401`; the SDK's `deleteProject(projectId, confirm)`; the local MCP server's `delete_project`) deletes a project and everything it owns. It is **destructive and irreversible**, and it is explicit: the body must be `{"confirm": "<the project id>"}`.

- `404 project_not_found` for an unknown or malformed id, **and for a project whose deletion has finished** (checked before the body, so a repeat after completion is `404` whatever it sends). A deleted project is indistinguishable from one that never existed.
- `400 confirmation_required` when the body is missing, is not a JSON object, or `confirm` is not exactly the project id. Nothing is touched. A body that is too large (`413`), too slow (`408`) or not `application/json` (`415`) keeps its own status.
- `204` when everything below is done.
- `502 project_deletion_failed` with `details: {step, reason}` (`step` is one of `access`, `runtime`, `domains`, `database`, `auth`, `env`, `artifacts`; `reason` a fixed code such as `auth_postgres_unreachable` or `failed`). The project is now **marked as being deleted**: it refuses all new work and serves nothing. **Repeat the same call to finish it.**
- `504 project_deletion_timeout` (`Retry-After: 5`) when the work outlasts 45 s. It keeps running; repeating the request waits for the same run (concurrent calls share one run per project).

**Order (the crash-safety argument).** Every step is idempotent and a repeat starts again from the top, so a crash between any two steps (the process dying included) is finished by repeating the call:

1. **Mark** the project deleting (`projects.deleting_at`, durable, one way). From this commit on no store creates anything for it (publish, preview, upload, environment, domain, database, Auth, token, OAuth grant), every authorized route answers `404 project_not_found` (a project token is dead: `401`), `ReleaseStore.current` reads as "no release" so the gateways serve nothing and a restart's reconcile starts nothing.
2. **access**: project tokens and project-scoped OAuth grants are revoked; every preview and its access codes are retired.
3. **runtime**: the supervisor refuses new work for the project, waits for its running rollout and destroys every instance (production and previews) and route.
4. **domains**: every custom domain is removed (the provider hostname is deleted or queued for the reconciler).
5. **database**: the [app database](app-databases.md#deleting-the-database) and its role are dropped.
6. **auth**: Auth is disabled, its PostgreSQL database `mfa_<h>` (with every user and session in it) and its two roles are dropped, and its configuration and sealed provider secrets are deleted.
7. **env**: the sealed environment values and revisions are deleted.
8. **artifacts**: the filesystem artifact store removes `artifacts/<project id>`. The object store (S3) does not: its blobs are content-addressed and shared between projects and it can neither list nor delete, so a deleted project's manifests and blobs stay there until a garbage collection exists (none yet).
9. **Complete**: `projects.deleted_at` is written, last.

**What is deleted, tombstoned or left.**

- *Deleted:* the app database and role (PostgreSQL), the Auth database and roles (PostgreSQL), the Auth configuration and provider secrets, the environment values and revisions, the runtime instances (VMs, routes and the in-memory state), the custom-domain hostnames at the provider, the filesystem artifacts.
- *Tombstoned (rows stay as history, marked):* the `projects` row (`deleting_at`, `deleted_at`); `api_tokens` (`revoked_at`); `oauth_grants` (revoked); `previews` (`deleted_at`) and `preview_access_codes` (revoked); `project_domains` (state `removed`); `release_history`, `production_pointers`, `deployments`, `runtime_instances`, `runtime_rollouts`, `project_runtime` and `artifact_runtimes` (append-only history, now unreachable). The project id and every preview slug it used stay **reserved forever** (`preview_slug_reservations` is permanent), so neither can be taken over.
- *Left alone:* object-storage blobs (above); ManyForge Data (`project_data`): no route creates data rows yet, so nothing tears it down, and a future change that adds them must add that step. The append-only triggers are unchanged except that the six `project_env_*` delete guards and `project_auth_no_delete` stand aside for a project that is being deleted.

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

## Environment values

Per-project environment variables for dynamic workloads ([ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md)), kept **per scope**, `preview` and `production`, which never share a value: a preview of a customer's site must not run with production secrets. They are write-only secrets. **There is no apply or rollout yet (block 4 of issue #14): a new revision is stored, and nothing reads it until the hosting runtime lands.**

- `GET /v1/projects/:id/env` answers `{scopes: [{scope, revision, updatedAt, names}]}`, one entry per scope. `revision` is `0` and `updatedAt` `null` for a scope that was never set. `names` is sorted. **No value, length or fingerprint is ever returned**, by any route, error or log.
- `PATCH /v1/projects/:id/env` takes `{scope, set?, unset?, expectedRevision?}`:
  - `scope`: `preview`, `production` or `both`. `set` maps names to text values (at most 32 KiB of UTF-8 each, no NUL); `unset` lists names to remove (a name that is not set is ignored). At least one name is required; a name in both lists is `400`.
  - **One call creates one new revision per affected scope**, all or nothing, even if a value is unchanged. `both` creates a revision in each scope; each scope has its own revision numbers.
  - `expectedRevision` is a compare-and-set against the revision you last saw (`0` means never set): a number for one scope, and for `both` an object `{preview?, production?}` naming the scopes to check. On a mismatch nothing is written in any scope and the answer is `409 env_revision_conflict` with `details: {scope, current}`.
  - Names match `^[A-Z_][A-Z0-9_]{0,127}$`; `PORT`, `HOST`, `NODE_ENV`, `PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `NODE_OPTIONS` and anything starting `MANYFORGE_` or `BUN_` are reserved (`422 invalid_env`, `details.reason`). At most 64 variables per scope (`422 env_limit_exceeded`).
  - `200 {updated: [scopes], scopes: [...]}` with the same entries as `GET`.
  - The JSON body may be up to 2.5 MB (the other JSON routes allow 16 KiB), `413` beyond that. Failures never echo a name or a value from the request.
- Authorization is per project like every other project route: no token or a bad one is `401`; another project's token and an unknown project are the same `404 project_not_found`. A server without `MANYFORGE_SECRETS_KEY` answers both routes `503 env_unavailable` after that. `MANYFORGE_MODE=disabled` does not switch them off (this is configuration, like [ManyForge Auth](#manyforge-auth-configuration)). `503 env_unavailable` also means the stored values cannot be read with the configured key (see `MANYFORGE_SECRETS_KEY` under [Process and routing](#process-and-routing)); the operator log has the event, never a value.

**How values are stored** (migration `0011_project_env`). Each revision is a complete snapshot of its scope: `project_env_revisions(project_id, scope, revision, created_at)` and `project_env_values(project_id, scope, revision, name, value_enc, key_version)`. A value is sealed with AES-256-GCM (HKDF-SHA256 of `MANYFORGE_SECRETS_KEY`, info `mf-env-v1`) and the AAD `projectId|env.<scope>.<NAME>.r<revision>|keyVersion`, so a ciphertext moved to another project, scope, name or revision fails to open. Revisions of a scope are exactly 1, 2, 3, ... (a trigger refuses anything else), values go only into the newest revision, and nothing is updated; an update keeps the newest 10 revisions and removes older ones only through a prune gate (`project_env_prune_gate`, the same idea as the OAuth one) that can never delete the newest revision. When rollouts exist they will pin the revisions they use and pruning will skip them; until then only the newest is protected.

## Dynamic artifacts and the runtime descriptor

[ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md). An artifact is **dynamic** when it contains the file `.manyforge/runtime.json`. The manifest format and the digest algorithm are unchanged: the descriptor is an ordinary entry, so the digest covers it. It is UTF-8 JSON of at most 16 KiB with exactly these keys (anything else is refused):

```json
{
  "schema": 1,
  "kind": "astro-ssr",
  "runtime": "bun-1.4.5",
  "entry": "server/entry.mjs",
  "port": 3000,
  "health": { "path": "/healthz", "timeoutSeconds": 30 },
  "memoryMiB": 128,
  "env": { "required": ["DATABASE_URL"], "optional": ["SENTRY_DSN"] }
}
```

- `schema` is `1`. `kind` is `astro-ssr` or `elysia`. `runtime` is an alias from ManyForge's built-in catalog (never an image): the only one is `bun-1.4.5`. `entry` is a file of the artifact ending in `.js`, `.mjs` or `.cjs`, not under `.manyforge/`.
- Optional: `port` (1024 to 65535, default 3000); `health.timeoutSeconds` (5 to 120, default 30); `memoryMiB` (the guest memory of the microVM; an integer from 96 to 4096 in the document and within the **operator's** minimum and maximum, 96 and 512 by default; absent means the operator's default, 256 MiB; see below); `env` and each of its lists (default empty). `health` and `health.path` are required: the path is origin-form (starts with one `/`, at most 256 bytes of printable ASCII, no query, fragment, backslash or `..` segment).
- `env` names match `^[A-Z_][A-Z0-9_]{0,127}$`, at most 64 in total without duplicates; `PORT`, `HOST`, `NODE_ENV`, `PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `NODE_OPTIONS` and anything starting `MANYFORGE_` or `BUN_` are reserved. The descriptor declares names, never values, and of the resources only `memoryMiB`: CPU, disk, lifetime and everything else stay the operator's (`cpuCount`, `diskMiB` and a `resources` object are unknown keys).

Validation happens while the upload streams. An invalid descriptor fails the commit before the stream ends, so nothing is stored or recorded: `422 runtime_descriptor_invalid` with `details: {field, reason}` (`field` is a path such as `port`, `health.path`, `env.required[2]` or `$` for the whole document; `reason` is a fixed code such as `out-of-range`, `unknown-alias`, `not-in-manifest`, `reserved-name`, `too-large`). No value from the descriptor is echoed. `memoryMiB` that is not an integer is `reason: invalid`; an integer outside the operator's minimum and maximum (`MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` and `..._MAX_MEMORY_MIB`, 96 and 512 by default; never below the 96 MiB guest floor, never above 4096) is `422 runtime_descriptor_invalid`, `details: {field: "memoryMiB", reason: "out-of-range"}`. The accepted value is stored with the artifact's runtime row (`artifact_runtimes.memory_mib`, migration 0026, `NULL` when undeclared) and every instance of that release (candidate, previews, restarts) gets a guest of that size; the supervisor clamps it into the operator's current bounds when it starts the VM. Admission counts each instance at its own size: `503 runtime_capacity` (`details.reason`: `instances`, `memory`, `memory_floor`, `cgroup_headroom` or `disk_floor`) when it does not fit, before anything is created. `GET /v1/runtime` reports `capacity.instances.max: null` when no instance cap (`MANYFORGE_RUNTIME_MAX_INSTANCES`) is set, and `capacity.memoryMiB.used` is the sum of the running guests' own sizes. A dynamic artifact is capped at 128 MiB in total (`413 artifact_too_large`, `details.reason: dynamic-artifact-too-large`; static artifacts keep the 256 MiB limit).

A valid dynamic artifact is answered with `runtime: {kind, runtime, entry, healthPath, env: {required, optional}}`, and its validated descriptor is recorded in `artifact_runtimes` (migration 0010, immutable, one row per project and digest). The artifact is the source of truth: a missing row (for example after restoring an older database while the artifact is still in the bucket) is rebuilt by re-parsing the descriptor.

Dynamic artifacts are accepted only in `artifact-hosting` mode (below). In `static-artifact-only` mode an artifact containing a descriptor is refused with `422 dynamic_hosting_disabled`, valid or not, because serving it as static files would publish its server code.

`/.manyforge/*` is never served on a preview or site host, for static artifacts too: it is an empty `404`, not even the artifact's own `404.html`.

## Dynamic hosting (REST)

[Hosting supervisor](hosting.md) (ADR 0012, issue #14 block 6). Everything here needs a server that runs dynamic artifacts; without one the runtime routes, and a preview or publish of a dynamic digest, answer `503 runtime_unavailable` (a dynamic digest is never served as files). Not reachable on a real server until the `artifact-hosting` mode is wired in (block 7); the routes are exercised through `server.fetch` over a fake sandbox runtime.

- **Previews.** Creating a preview of a dynamic artifact starts its own instance with the **preview** environment and answers `instance: {state}` (`static`, `starting`, `ready`, `restarting`, `failed`, `paused`, `unavailable`, `unknown`); `starting` becomes `ready` after the health gate. A preview that cannot start is **refused and not created**: `409 env_incomplete` (`details: {missing, scope: "preview"}`) or `503 runtime_capacity`. Deleting a preview destroys its instance.
- **Publish and rollback** go through the supervisor. A project has at most one running and one queued publish, rollback or env apply: the next is `409 rollout_in_progress` at once. A dynamic candidate starts beside the live release with the production environment and must pass its health gate before the pointer moves. The call waits at most **45 s**: finished is `200` with the usual body plus `rolloutId` (`null` when nothing was rolled out, for example publishing the live digest again); still running is `202 {rolloutId, state}` (`rolloutId` is `null` while the call is queued behind another rollout of the same project) and the rollout carries on. `409 health_check_failed` means the live release is unchanged (`details.rolloutId`, read it and the logs); `409 env_incomplete`, `409 rollout_in_progress`, `503 runtime_capacity` refuse before anything starts. Publishing or rolling back to a static digest also retires the instance of the dynamic release it replaces.
- **Publishing the live digest again** (a client retrying a publish whose answer it lost) is idempotent and answered **at once**: `200 {digest, seq, changed: false, at, siteUrl, rolloutId: null}`, no rollout row, no instance, and `expectedCurrentDigest` is not compared (like the release store, so a retry whose first attempt landed succeeds). It does not queue behind the project's other rollouts and is never `409 rollout_in_progress`, **also while another rollout of the project is running**: the answer reports the committed release pointer at that instant, it does not wait for the running rollout, and that rollout may still move the pointer afterwards (read `GET /releases` or the rollout to see where it ends). A first publish never takes this path (a live digest means a release exists, so nothing is wiped). A dynamic release whose instance is not healthy is *not* "already live": publishing its digest again repairs it with a `recycle` rollout. A rollback to the live digest is unchanged (it still goes through the project's rollout queue).
- **`cleanupPending`.** After the release pointer has moved, destroying the previous instance's VM can be rejected by the runtime. That never fails the call: it is the normal `200` (also for rollback, and `rollout` of an env apply) with **`cleanupPending: true`**, the rollout is `completed` and the new release serves. The old guest keeps its **capacity slot** (it may still run, so `capacity.used` counts it and a rollout that needs the slot is refused `503 runtime_capacity` meanwhile) and is retried in the background with a bounded backoff (2 s, 5 s, 15 s, 30 s, then every 60 s, 20 attempts) until the runtime confirms it gone; its instance row stays `draining` until then, then becomes `destroyed`. After the last attempt it stays held (`cleanup_abandoned` event) and a restart's reconciliation destroys it. Nothing for the client to do.
- **Environment apply.** `PATCH /env` takes `apply` (boolean). The default is `true` when the scope includes `production`: after the new revision is stored, an `env_change` rollout starts a candidate with the new values; `rollout` is `null` (nothing to apply, or `apply: false`, or only `preview`), `{rolloutId, state: "completed"}`, or with `202` `{rolloutId, state}` while it runs. The values are stored even when the rollout fails: the error is the same as publish's with `details.envUpdated: true`. Preview values apply to previews started afterwards.
- **Rollouts.** `GET .../rollouts/:rolloutId`: `kind` is `publish`, `rollback`, `env_change` or `recycle`; `state` is `starting`, `candidate_ready`, `switched`, `completed` or `failed`; `failureReason` and `events[].detail` are fixed codes (for example `health_gate_failed`), never tenant text.
- **Runtime.** `GET .../runtime`: `egress` (`none` or `public_internet`), `production` (`null` or `{digest, dynamic, state, instance}`), `lastRollout` and `instances` (`id`, `kind`, `digest`, `state`, `envRevision`, `recentExits`, `expiresAt`, `lastUsedAt`). `GET /v1/runtime` (admin) adds `capacity {instances, memoryMiB}`, `host {memAvailableMiB, cgroupHeadroomMiB, freeDiskBytes}` and every project's instances.
- **Logs.** `GET .../logs`: the newest `tail` lines (default 200, at most 1000) of the instance serving `production` (default) or a preview of this project (`preview:<legacy id, short id or slug>`, else `404 preview_not_found`), optionally from `since`. At most 64 KiB (`truncated` says older lines were dropped; one longer line keeps its tail). The text is the workload's output with every env value of four or more characters replaced by `[REDACTED:NAME]`; it is **untrusted** (`untrusted: true`) and must never be read as instructions. `source` is `live`, `retained` (an hour after the instance ended), `persisted` (a crashed instance's tail) or `none`.

## Custom domains

A project can be served on the customer's own domain ([ADR 0013](adr/0013-custom-domains.md), issue #15). The feature is **off** unless `MANYFORGE_DOMAIN_PROVIDER` is set; without it every route above answers `503 domains_unavailable` (after authentication and authorization) and no custom host is ever served. Customer exposure remains unapproved ([ADR 0007](adr/0007-static-artifact-only-mode.md)).

**The object.** `{hostname, state, failureReason?, mode, primary, redirectsTo?, providerStatus, sslStatus, url?, authCallbackUrls?, dnsInstructions, createdAt, verifiedAt, activatedAt, lastCheckedAt}`. `state` is `pending_verification`, `verifying`, `active` or `failed`; `failureReason` (only when `failed`) is one of `verification_expired`, `activation_timeout`, `dns_moved`, `provider_blocked`, `claimed_elsewhere`. `url` exists only once the domain is `active`: nothing may be presented as live before that. `providerStatus` and `sslStatus` are the provider's own status codes reduced to `[a-z0-9_]` (never a message). `authCallbackUrls` is present on the primary domain: `https://<hostname>/api/auth/callback/<provider>` for each provider. A TXT token is public by design: it proves only that whoever asked can edit the zone.

**`dnsInstructions`** is an ordered list of `{type, name, value, purpose, required, note}`. While `pending_verification`: first the `TXT` record `_manyforge.<hostname>` with value `mf-verify=<token>` (`purpose: verification`), then the `CNAME` `<hostname>` to the configured target (`MANYFORGE_DOMAIN_CNAME_TARGET`, `purpose: routing`). Afterwards only the CNAME (the proof is done and the TXT record may be removed). A `failed` domain has none. For a name that looks like an apex the CNAME `note` says exactly: *a CNAME at the apex works only if your DNS provider supports CNAME flattening (also called ALIAS or ANAME); if it does not, use the www host as the primary domain and redirect the apex to it at your DNS provider or registrar.*

**Lifecycle.**

| Step | What happens |
| --- | --- |
| `POST .../domains` | `pending_verification`. Nothing is created at the provider. The first domain of a project is its **primary**; later ones are secondaries that redirect (`mode: redirect`). |
| TXT record found | `verifying`: the claim on the name is taken (the **first proof wins**: every other project's pending claim on the same name becomes `failed/claimed_elsewhere` in the same transaction) and the provider hostname is created (adopting one that already exists) and polled. |
| provider `active` and certificate `active` | `active`: only now is the host routable. |
| 14 days pending, 7 days verifying | `failed` (`verification_expired`, `activation_timeout`). |
| `active` | checked at the provider every 24 hours (every 6 hours while it reports `moved` or `blocked`). `moved` or `blocked` for 72 hours: `failed` (`dns_moved`, `provider_blocked`) and the claim is released. A provider hostname that disappeared is created again. |
| `failed` or removed | the provider hostname is deleted; `cleanup_pending` keeps the row queued until the provider confirms. Removed rows are tombstones: nothing is ever deleted from the table. |

Checks run on a reconciler every 60 seconds with a jittered next check per row and at most about 20 provider calls per tick; a `429` pauses the provider until `Retry-After`. At startup the provider's hostnames are listed once and any that no row accounts for are **reported, never deleted**. Provider and DNS failures never change a state by themselves; they only reschedule. `POST .../verify` calls within 5 seconds of the last check are answered from storage.

**Routing.** An active domain resolves through an in-memory table rebuilt after every committed write and on every tick; routing never reads the provider. The primary serves the project's published site exactly as its `prj-` host does (the `prj-` host keeps serving and is not redirected). A secondary domain answers `308` to `https://<primary><path>?<query>` for every method, only while the primary is active. A tenant `Set-Cookie` with a `Domain` attribute is always dropped on a custom host. `/v1`, `/mcp`, `/oauth`, `/docs`, preview access links and every other platform route exist on the management and preview hosts only: on a custom host they are ordinary paths of the site. ManyForge Auth uses the primary active domain as the site's origin and the project's auth instance is rebuilt when the primary changes.

**Limits.** At most 5 domains per project and 90 in total (every state but removed); `429 domain_limit` (`details.scope` is `project` or `global`). A name is valid when it is lowercase ASCII letters, digits and hyphens in at least two labels (international names in their `xn--` form) with no trailing dot, port, wildcard, IP literal or underscore; `422 invalid_hostname` otherwise. `422 reserved_hostname` for any name that equals, is under or is an ancestor of the management host, the preview or site base domain, the CNAME target or the Cloudflare zone (so `com.br`-style suffixes are refused as ancestors of the operator's own domain).

Settings (all validated at startup; messages name variables, never values):

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_DOMAIN_PROVIDER` | `cloudflare` (Cloudflare for SaaS custom hostnames on the operator's zone) or `caddy` (ManyForge's own Caddy issues the certificates, [TLS and Caddy](tls.md)). Unset: the feature is off. |
| `MANYFORGE_DOMAIN_CNAME_TARGET` | Required with a provider. What customers' CNAME records point to; the site base domain or a name under it, never the management host. |
| `MANYFORGE_CF_API_TOKEN`, `MANYFORGE_CF_ZONE_ID` | Required with `cloudflare`, refused with `caddy`. The token (20 to 128 characters of `A-Za-z0-9_-`) lives in a private field of the configuration, is only ever sent as a bearer header to `api.cloudflare.com`, and is never logged or returned. The zone id is 32 lowercase hex characters. |
| `MANYFORGE_CF_ZONE_NAME` | Optional with `cloudflare`: the zone's own name (an ancestor of the CNAME target), refused as a customer domain. |

## Modes

`MANYFORGE_MODE=static-artifact-only` is the working mode. `MANYFORGE_MODE=artifact-hosting` ([ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md)) is accepted by configuration parsing, but **the process refuses to start in it** (`failed to start: MANYFORGE_MODE=artifact-hosting needs the BoxLite hosting runtime ...`) until the hosting runtime is wired into the server: running it as static plus validation would let the static gateways serve a dynamic artifact's server code as files. `MANYFORGE_MODE=disabled` is ADR 0007's off switch: the process still starts, both gateways keep serving existing previews and published sites, and rollback, release listing, preview deletion and project creation keep working. Anything that accepts new artifacts or new publications, that is artifact upload, preview creation and publish, returns `503 static_mode_disabled` after authentication and authorization (so an unauthenticated caller still gets 401 or 404). The `/auth` configuration routes are not affected by the mode (see [ManyForge Auth configuration](#manyforge-auth-configuration)). Publication pointers, release history and security gates are never reset by switching modes.

## Process and routing

`packages/server/src/main.ts` is the single entry point: `bun run --cwd packages/server start`, or from the repository root `bun run packages/server/src/main.ts`. One `Bun.serve` routes by the request authority only:

| Host | Handler |
| --- | --- |
| `<managementHost>` (exact, optional port) | management API |
| `<preview id>.preview.<previewBaseDomain>` (flat layout: `pv-<preview id>.<baseDomain>`; id is legacy 32-hex, 12-character or slug) | preview gateway (`?k=` access code or legacy `?mf_token=`, then host-only cookie) |
| `prj-<uuid>.<siteBaseDomain>` (flat layout: `prj-<uuid>.<baseDomain>`) | production gateway (public, unauthenticated artifact serving) |
| `/api/auth` and `/api/auth/*` on a site or preview host | ManyForge Auth through the gateway when it is configured, otherwise an empty `404` (see [ManyForge Auth](auth.md#routing)). The gateway filters the response there: only `__Host-mf_auth.*` cookies are passed on. |
| an active custom domain ([Custom domains](#custom-domains)) | production gateway for its project (primary), or `308` to the primary (secondary) |
| anything else | empty `404` |

Configuration comes only from environment variables and is validated strictly; unknown `MANYFORGE_*` names are rejected, error messages name variables and never echo values.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_MODE` | Required, exactly `static-artifact-only` (the explicit opt-in required by ADR 0007), `artifact-hosting` (ADR 0012; does not start yet) or `disabled` (see [Modes](#modes)). There is no default. |
| `MANYFORGE_DATA_ROOT` | Required. Normalized absolute path of an existing directory owned by the process user with mode `0700`. Holds `manyforge.db` and `store/` (the artifact store). |
| `MANYFORGE_MANAGEMENT_HOST` | Required. DNS name, no port or IP. |
| `MANYFORGE_HOST_LAYOUT` | Optional, exactly `nested` (the default) or `flat`. See [Flat host layout](#flat-host-layout). |
| `MANYFORGE_PREVIEW_BASE_DOMAIN` | Required in the nested layout, refused in the flat one. Previews are served at `<id>.preview.<this>`. |
| `MANYFORGE_SITE_BASE_DOMAIN` | Required in the nested layout, refused in the flat one. Sites are served at `prj-<uuid>.<this>`. |
| `MANYFORGE_BASE_DOMAIN` | Required in the flat layout, refused otherwise. The one shared base domain (see below). |
| `MANYFORGE_PREVIEW_SECRET` | Required. Hex, at least 32 bytes (64 characters), for preview tokens and cookies. |
| `MANYFORGE_LISTEN_PORT` | Required, 1 to 65535. |
| `MANYFORGE_LISTEN_ADDRESS` | Optional IP literal. Defaults to `127.0.0.1`; it is never a wildcard unless the operator sets one. |
| `MANYFORGE_SECRETS_KEY` | Hex, at least 32 bytes. **Required with `MANYFORGE_MODE=artifact-hosting`, refused in every other mode.** The master key of per-project [environment values](#environment-values). Back it up: without it the values are lost. See [Docker deployment](deploy-docker.md#manyforge_secrets_key-and-its-backup). |
| `MANYFORGE_AUTH_DATABASE_URL`, `MANYFORGE_AUTH_KEY`, `MANYFORGE_TRUSTED_PROXIES` | Optional, enable and configure ManyForge Auth; all-or-nothing, validated at startup. See [ManyForge Auth](auth.md#configuration). |
| `MANYFORGE_OPERATOR_PASSWORD` (or `MANYFORGE_OPERATOR_PASSWORD_HASH`, not both), `MANYFORGE_MCP_ALLOWED_ORIGINS`, `MANYFORGE_MCP_ALLOW_STATIC_TOKENS` | Optional, turn on the remote MCP endpoint and its OAuth authorization server. See [MCP](mcp.md#remote-mcp-the-authorization-server). `MANYFORGE_TRUSTED_PROXIES` is independent of auth. |
| `MANYFORGE_TLS_ASK_PORT`, `MANYFORGE_TLS_CA`, `MANYFORGE_TLS_ACME_EMAIL`, `MANYFORGE_TLS_HTTP_PORT`, `MANYFORGE_TLS_HTTPS_PORT`, `MANYFORGE_TLS_CADDY_STORAGE` | Optional, turn on TLS termination by Caddy in front of the listener: a loopback-only `ask` listener for on-demand certificates and the inputs of the generated Caddyfile. The listener address must then be exactly `127.0.0.1` or `::1`. See [TLS and Caddy](tls.md#configuration). |
| `MANYFORGE_BLOB_STORE`, `MANYFORGE_S3_ENDPOINT`, `MANYFORGE_S3_BUCKET`, `MANYFORGE_S3_REGION`, `MANYFORGE_S3_ACCESS_KEY_ID`, `MANYFORGE_S3_SECRET_ACCESS_KEY`, `MANYFORGE_BLOB_CACHE_BYTES` | Optional. `MANYFORGE_BLOB_STORE=fs` (default) keeps artifacts on disk; `s3` stores them in an S3-compatible bucket such as Cloudflare R2 with a bounded local cache. With `s3` the endpoint, bucket and both credentials are required; without it any `MANYFORGE_S3_*` or cache variable is an error. See [Artifact storage in Cloudflare R2](deploy-docker.md#artifact-storage-in-cloudflare-r2-opt-in) and [ADR 0011](adr/0011-artifact-blobs-in-s3-compatible-object-storage.md). |
| `MANYFORGE_DOMAIN_PROVIDER`, `MANYFORGE_DOMAIN_CNAME_TARGET`, `MANYFORGE_CF_API_TOKEN`, `MANYFORGE_CF_ZONE_ID`, `MANYFORGE_CF_ZONE_NAME` | Optional, turn on customer-owned domains. See [Custom domains](#custom-domains) and the [owner setup](deploy-docker.md#custom-domains-cloudflare-for-saas). |
| `MANYFORGE_DATA_ENABLED` | Optional, `1` or `0`. `1` provisions per-project data databases (no routes yet) and requires the auth settings and a larger PostgreSQL connection capacity. See [ManyForge Data](data.md#configuration). |

Startup rejects overlapping domains with the existing gateway guards (management host equal to, under or above the preview domain; site base equal to, above or under the preview base or the management host). The URLs handed out are always `https://` with no port, because TLS is terminated outside this process (a reverse proxy; Caddy, see [TLS and Caddy](tls.md)); the preview cookie is `Secure`. **Domain separation is partial.** The startup guard compares the configured names only; it has no Public Suffix List, so it cannot tell whether two names share a registrable domain, and it adds no heuristic for that. As ADR 0007 requires, the operator must give previews a dedicated registrable domain (ideally one on the Public Suffix List) that is not shared with the management host or the sites, so tenant pages cannot set cookies on each other or on management. The guard only refuses the overlaps it can see by name (equal, ancestor or descendant). The process opens the SQLite database, applies migrations, binds the socket and only then bootstraps the admin token.

### Flat host layout

`MANYFORGE_HOST_LAYOUT=flat` with one `MANYFORGE_BASE_DOMAIN` is for operators whose only certificate is a single-level wildcard (`*.<base>`, for example Cloudflare Universal SSL on the free plan): every host is exactly one label under the base.

| Host | Handler |
| --- | --- |
| `<managementHost>` (exact, optional port; one label under the base) | management API |
| `pv-<preview id>.<base>` (legacy 32-hex id, 12-character id or slug) | preview gateway |
| `prj-<uuid>.<base>` | production gateway |
| anything else, the bare base included | empty `404` |

- Classification is by exact pattern, case-insensitive with one optional port stripped. Extra labels, a trailing dot, a malformed `pv-` id, a `prj-` label that is not a canonical uuid and any foreign base are an empty `404` on every surface. A preview host never serves a site, a site host never serves a preview and neither serves `/v1`; the `/api/auth` rules of the nested layout apply unchanged (see [Process and routing](#process-and-routing) above and [ManyForge Auth](auth.md#routing)).
- Startup refuses a management host that is the base itself, is not exactly one label under it, or whose label starts with `prj-` or `pv-`. `MANYFORGE_BASE_DOMAIN` replaces both nested base-domain settings, which are refused when the layout is `flat`; `MANYFORGE_BASE_DOMAIN` is refused when it is not. The nested overlap guards are unchanged and still apply in the nested layout.
- The preview token and the `__Host-mf_preview` cookie are bound to the preview id, and in this layout the id maps to exactly one host. The cookie has no `Domain` attribute (host-only) and cannot be set from a sibling label.
- `siteUrl` (project creation, publish, rollback, release listing) is `https://prj-<uuid>.<base>/`; a preview's `url` is `https://pv-<id>.<base>/` and its `accessUrl` adds `?k=<10-character-code>`. The SDK and the MCP tools return these values unchanged; neither builds a host name itself.
- The TLS `ask` decision and the generated Caddyfile follow the layout (the Caddyfile proxies the management host and `*.<base>`).
- The nested guards that keep sites, previews and management on separate domains **cannot hold here by definition**: all of them share one registrable domain. See the [threat model](threat-model.md) and the [Cloudflare Tunnel and Nginx Proxy Manager recipe](deploy-docker.md#flat-host-layout-cloudflare-tunnel--nginx-proxy-manager).
