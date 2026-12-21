# ManyForge Auth: storage, keys, provisioning and routing

Implements [ADR 0008](adr/0008-project-auth-and-data-baas.md) (package `@manyforge/auth-service`, the gateway's `auth-route.ts` and the server wiring): per-project storage and provisioning, the instance manager that runs one Better Auth per active project, and the routing of `/api/auth/*` on site and preview hosts. The management API, management SDK and MCP tools that enable auth and set providers are described in [Management API and agent workflow](#management-api-and-agent-workflow); the browser client and server-side user reader in `@manyforge/auth` are described in [Browser client (`@manyforge/auth`)](#browser-client-manyforgeauth). Nothing here is exposed to customers.

## Configuration

The PostgreSQL image's empty-password disable path is fully off only when `MF_PG_ADMIN_PASSWORD`, `MANYFORGE_AUTH_KEY`, and `MANYFORGE_APP_DATABASE_ADDRESS` are all unset/empty. A non-empty auth key or app-database address with no admin URL is an invalid partial configuration and startup fails closed.

`loadAuthConfig(env)` is all-or-nothing. With neither `MANYFORGE_AUTH_DATABASE_URL` nor `MANYFORGE_AUTH_KEY` set, auth stays off. If either is set, both must be valid. **An empty value means unset** (for these two and for `MANYFORGE_TRUSTED_PROXIES`): a deployment platform that passes every declared variable hands over empty strings, and the compose file builds the URL from the PostgreSQL password, which is empty when PostgreSQL is not in use. Unknown `MANYFORGE_AUTH_*` names are rejected, and error messages never contain values.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_AUTH_DATABASE_URL` | `postgres://` URL of the platform admin role (see the admin role rules below). Requires PostgreSQL 16 or newer. Only `sslmode` is accepted as a query parameter. **A host that is not loopback (`localhost`, `127.0.0.0/8`, `::1`) requires `sslmode=verify-full`**: the link carries the admin credentials and every tenant secret, so it must be encrypted and authenticated. Loopback may omit it. **A unix socket is local too**: the host is the percent-encoded absolute socket directory (`postgres://mf_admin:<password>@%2Frun%2Fmanyforge-pg/postgres`; a plain normalized path of `[A-Za-z0-9._-]` segments, written encoded so it cannot pass for a DNS name), and `sslmode` must then be absent or `disable`. The production compose file uses this ([ADR 0014](adr/0014-app-databases.md)). |
| `MANYFORGE_AUTH_KEY` | Hex, at least 32 bytes. See key management. |
| `MANYFORGE_TRUSTED_PROXIES` | Optional. Comma-separated IP literals of reverse proxies whose forwarded client address may be trusted. Customer exposure requires it (ADR 0008). Alone it does not turn auth on. |

These are read by the server's `loadConfig` (they are in its known-settings list, so a typo in any `MANYFORGE_AUTH_*` name still fails startup). Without them ManyForge Auth is off: `/api/auth/*` answers an empty `404` and no PostgreSQL connection is made. With them, startup creates the provisioner and the instance manager, checks the PostgreSQL connection capacity (below), binds, and then runs `reconcile()` in the background. Startup also refuses to run when any of `BETTER_AUTH_TELEMETRY`, `BETTER_AUTH_TRUSTED_ORIGINS`, `BETTER_AUTH_SECRET`, `AUTH_SECRET` or `BETTER_AUTH_SECRETS` is set (even to a value), because Better Auth reads them in addition to its options: the first two would override the explicit settings below, and the secret variables would be a second, process-wide source of key material next to each project's own secret. Error messages name the variables, never their values.

The admin role is checked every time provisioning runs. Provisioning refuses (`admin_role_unsafe`) without creating or changing anything if the role:

- is a superuser, has `BYPASSRLS`, or lacks `CREATEDB` or `CREATEROLE`;
- is a member, directly or indirectly, of any superuser or `BYPASSRLS` role (for example `GRANT postgres TO admin`);
- is a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`;
- is connected through `SET ROLE` (`session_user <> current_user`).
- has a maintenance database whose `public` schema anyone but its owner (and the admin itself) may create in.

Every privileged connection (the admin pool, the owner-role sessions and the Better Auth migration pool) is made with the search path pinned to `pg_catalog, pg_temp` (a startup option appended after any in the URL, then set and verified as the session's first statement), and the admin session overrides `createrole_self_grant` to empty so the roles it creates give it no `INHERIT` or `SET`. Catalog lookups and advisory locks in the provisioner are schema-qualified and explicitly typed. See [ManyForge Data, Trusted sessions](data.md#trusted-sessions); Better Auth's migrations name their schema (`schemaName`), so they do not depend on the search path.

## What provisioning creates

`AuthProvisioner.ensureProvisioned(projectId)` derives every name from the canonical project id `prj_<uuid>` (32 hex digits `h`, no dashes) and from nothing else. Names are validated against a strict pattern before being quoted into SQL.

| Object | Name | Notes |
| --- | --- | --- |
| Database | `mfa_<h>` | owned by the owner role; `PUBLIC` has no access |
| Owner role | `mfa_<h>_own` | `NOLOGIN`; owns the database and schema `auth`; runs Better Auth migrations |
| Runtime role | `mfa_<h>_rt` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3`; `search_path = auth` in that database |

The runtime role has `CONNECT` on its own database, `USAGE` on schema `auth`, DML on its tables and `USAGE` on its sequences. It cannot create objects in `auth` or `public`. The Better Auth tables (`user`, `session`, `account`, `verification`, ...) live in schema `auth`; `public` is left empty and closed for later use by ManyForge Data.

The runtime password is generated, stored encrypted in SQLite, and sent to PostgreSQL only as a pre-computed `SCRAM-SHA-256` verifier (4096 iterations), so the plaintext never reaches the server or its logs.

Databases are created `TEMPLATE template0 ENCODING 'UTF8'`, so nothing left in `template1` is inherited.

Objects that already exist under a project's names are accepted only if they carry nothing ManyForge did not put there. Provisioning fails with `preexisting_state_unsafe` when the `_own` or `_rt` role is a member of any role, has a role-level setting, an expiry (`VALID UNTIL`), or a per-database setting other than our `search_path`; when the database ACL names a grantee other than the owner role, the runtime role or the admin; or when the `auth` schema ACL does. The attribute check (not superuser, no `CREATEDB`/`CREATEROLE`/`REPLICATION`/`BYPASSRLS`) still applies, and the connection limit and login flag are verified too.

The flow is idempotent. Each run takes an in-process lock and a PostgreSQL advisory lock (polled with `pg_try_advisory_lock`, so the wait has its own bound of 60 s, separate from the statement timeout; a timeout answers `lock_timeout` and does not touch the row). It re-reads the row under the lock, honours `enabled`, then converges every step: roles, password, database, privileges, schema, Better Auth migrations, grants, `search_path`. A connection whose rollback or unlock fails is destroyed rather than returned to the pool.

Status writes are compare-and-set: `provisioning` -> `ready` or `failed`, `failed` -> `provisioning` before a retry, and `ready` -> `ready` for an upgrade; a stale writer cannot overwrite a newer state. On success the row is `ready` at the current `AUTH_SCHEMA_VERSION`. On error a `provisioning` row becomes `failed` with a fixed reason code (for example `database_failed`), never an error message. **A failed upgrade of a previously `ready` row does not flip it**: it stays `ready` and usable at its last-known-good version, and the failure is reported to the caller (and `onFailure`) and retried by the next `reconcile()`. `reconcile()` re-drives every enabled row that is `provisioning`, `failed` or provisioned by an older schema version, and is meant to run at startup. Disabling auth sets `enabled = 0` (and bumps `config_version`, see below) and drops nothing; the provisioner never drops a database, schema or role. The credential getters return nothing unless the project is enabled and `ready`.

Control-plane state lives in SQLite migration `0005_project_auth` (`project_auth`, `project_auth_providers`), accessed through `ProjectAuthStore`. `project_auth` rows are never deleted, their identity never changes and their version counters (`schema_version`, `config_version`, `secret_version`, `key_version`) never decrease; provider rows can be removed to unlink a provider. `CHECK` constraints enforce the name derivation and the encrypted-envelope shape. `updated_at` is only constrained to be at least `created_at`; the store additionally keeps it from moving backwards.

### PostgreSQL operator notes

- Roles created by `CREATEROLE` are not given `SET`/`INHERIT` on themselves; the provisioner grants the admin `SET` (no inheritance) on each owner role to create databases and run migrations as it.
- `PUBLIC` keeps `CONNECT` on the maintenance database (`postgres`) and `template1` on a stock server; a runtime role can connect there but sees no tenant data. Revoking `CONNECT` on those databases from `PUBLIC` is recommended hardening, and is what the platform image of [ADR 0014](adr/0014-app-databases.md) (`deploy/postgres`) does (it grants `CONNECT` on `postgres` to `mf_admin` only).
- Per-project connection and request quotas are required before customer exposure (ADR 0008).
- The platform PostgreSQL needs its own backup, restore and upgrade policy: see issue #17.

## Management API and agent workflow

Auth is switched on and configured per project through the [REST API](api.md#manyforge-auth-configuration), the SDK and the MCP tools (`get_auth_config`, `set_auth_enabled`, `set_auth_provider`, `remove_auth_provider`; see [MCP and SDK](mcp.md)). The routes authorize like every project route (a project token reaches only its own project; foreign, unknown and non-canonical ids are the same `404`), are not blocked by `MANYFORGE_MODE=disabled`, answer `503 auth_unavailable` on a server without `MANYFORGE_AUTH_*`, and take strict JSON.

- **Enable** runs `ensureProvisioned` synchronously (deadline 30 s, then `504 auth_provisioning_timeout`; the run continues and a repeat call joins it). A failure is `502 auth_provisioning_failed` with the fixed reason code only. The call is idempotent and safe under concurrency: the provisioner is single-flight per project in the process and takes the PostgreSQL advisory lock across processes. A row that was disabled is first set to enabled (the provisioner refuses disabled rows) and then converged, so **re-enabling returns to the same database, secrets and users**. If the run answers `auth_disabled` but the row is enabled again by then, the route drives it once more before reporting `409 auth_conflict`.
- **Disable** serialises with a first enable: while a project has no row and an enable run is in flight (the provisioner creates the row only after its async preflight), the disable waits for that run (bounded by the same deadline, else `504`), because setting the flag on a missing row would do nothing and the run would then create the row enabled. With a row present the flag is flipped at once, and the provisioner re-reads it under its lock and refuses disabled rows. It sets `enabled = 0`, drops nothing and bumps `config_version`; the manager's next freshness check (and an explicit `retire` the API issues right away) ends the instance and its pool, and `/api/auth/*` answers an empty `404`. It never creates a row for a project that never had auth. `ProjectAuthStore.setEnabled` bumps `config_version` only when the flag really changes.
- **Providers** need auth enabled (`409 auth_not_enabled`). The client secret is write-only (never in a response, error or log), bounded (512 characters), sealed with the provider-specific AAD and stored as an `mfe1.` envelope; setting or removing a provider bumps `config_version` so the running instance is rebuilt (the old pool ends before the new one connects) and `GET /api/auth/mf/config` lists the provider on the site host only. The secret does pass through the agent's context and the model provider on its way in (MCP and SDK both document this); use credentials created for this project only.

An agent workflow, with the MCP tools (the SDK and REST calls are one-to-one):

```text
1. create_project                                   -> projectId, siteUrl
2. set_auth_enabled {project_id, enabled: true}     -> state "ready"; authUrl, callbackUrls
3. (optional) register callbackUrls.google with Google Cloud, then
   set_auth_provider {project_id, provider: "google", client_id, client_secret}
                                                    -> providers: [{id: "google", enabled: true, clientId}]
4. deploy_preview / publish as usual; the site's browser code uses
   @manyforge/auth (`createAuth()`) on the same origin, and SSR apps call
   getUser(request) from @manyforge/auth/server
5. Later: remove_auth_provider (sign-in with it stops), or set_auth_enabled {enabled: false}
   (all sign-in stops; nothing is deleted, enabling again restores it)
```

```ts
const forge = createClient({ baseUrl, token });
await forge.setAuthEnabled(projectId, true);
const { callbackUrls } = await forge.getAuth(projectId);
await forge.setAuthProvider(projectId, "github", { clientId, clientSecret });
```

## Key management

`MANYFORGE_AUTH_KEY` is the master key for every secret in `project_auth` and `project_auth_providers`: the runtime role password, the Better Auth secret and OAuth client secrets. The data key is `HKDF-SHA256(key, info = "mf-auth-v1")`. Each value is sealed with AES-256-GCM, a random 96-bit nonce, and AAD `projectId|column|key_version`, so ciphertext copied to another project, column or key version fails to open. A provider's client secret uses the column label `project_auth_providers.client_secret_enc:<provider>`, so secrets cannot be swapped between providers either. The stored form is the versioned envelope `mfe1.<key_version>.<base64url(nonce || ciphertext || tag)>`.

**Back the key up separately from the SQLite database and from the PostgreSQL backups** (issue #17). Without it:

- The encrypted runtime passwords cannot be recovered. The roles can be re-keyed only by re-provisioning with new secrets.
- The Better Auth secrets are lost, so existing user sessions cannot be verified.
- Stored OAuth client secrets cannot be read.

Keeping the key next to the database backup defeats the encryption. Treat a lost key like a lost database. Rotation is not implemented yet: the `key_version` column and the envelope version are in place, but only version 1 exists. Do not change the key of a running installation.

## Instance manager

`AuthInstanceManager` (`instance-manager.ts`) answers `handle(projectId, request)` for the gateways. It keeps one Better Auth instance and one `pg` pool per active project.

- **Freshness.** Each request reads the project's `project_auth` row (SQLite, synchronous). A row that is not `enabled` and `ready` answers an empty `404` and drops the instance. A different `config_version` (provider added, changed or removed), `secret_version` or `key_version` retires the old instance and builds a new one; the old instance finishes its in-flight requests (bounded wait of 15 s) and its pool is ended *before* the new one connects, because the runtime role is limited to three connections. Builds are single-flight per project.
- **Bounds.** At most `MAX_INSTANCES = 24` instances, each with a pool of `max 3`, `idleTimeoutMillis 30000`, `connectionTimeoutMillis 5000` and `statement_timeout 5000`, using the runtime role's connection string. An instance is evicted (least recently used first, or after 10 minutes idle) only when it has no request in flight; pools still closing count toward the cap. When every slot is busy a new project gets `503 {"error":{"code":"auth_busy"}}` with `Retry-After: 2`. A request that takes more than 15 s is answered `504`, but its slot stays accounted for until the handler really finishes.
- **Startup check.** Ordinary roles must be able to hold `24 * 3` instance connections, the provisioner's admin pool (`4`) and the owner-role connection each running provision opens (`4`), plus `5` of operator headroom: **85 usable connections** (`MIN_AVAILABLE_CONNECTIONS`). "Usable" is `max_connections - superuser_reserved_connections - reserved_connections`, because neither reservation can be used by these roles; startup reads all three settings from the server, so the `max_connections` it effectively requires is 85 plus the two reservations (88 with PostgreSQL's defaults of 3 and 0). If PostgreSQL answers at startup with insufficient capacity, startup refuses and reports the shortfall. If PostgreSQL is unreachable, ManyForge warns and continues startup; enabled Auth routes answer an empty `503` with `Cache-Control: no-store` while capacity is unverified or insufficient, and SSR receives the `unavailable` state. Foreground Auth enable requests do not provision or change the enabled flag against unverified/insufficient capacity; after authorization they fail with `503 auth_unavailable`. Disable requests remain available. While unreachable, a background retry continues until PostgreSQL is reachable; successful verification enables background reconciliation and Auth requests. If a background check finds insufficient capacity, the condition is logged and retries stop; the operator must correct capacity and restart ManyForge.
- **Limits.** Better Auth's counters live in a process-wide store keyed `<projectId>:<ip>|<path>`, so evicting and rebuilding an instance never resets them (bounded at 100 000 counters, and it fails closed: a live counter is never evicted to make room, so a flood of distinct keys cannot reset the limit of the key it wants to abuse; when the table is full of live counters a request with a *new* key is denied until some expire). In front of Better Auth there are two token buckets, both answering `429` with `Retry-After: 1`: one per (project, client address) at 10 requests per second, checked first, and one per project at 50 per second. See [Rate limits](#rate-limits).
- **Diagnostics** pass through a redacting logger: only warnings and errors, no connection strings, long token-like strings or control characters, error arguments reduced to their class and SQLSTATE, and a message that is not a string (Better Auth does not guarantee one) is coerced rather than crashing the logger. An error that is not an API error (a PostgreSQL failure, a statement timeout) is not logged by Better Auth at all: it propagates to the manager, which logs one line (`auth handler failed (<class> <SQLSTATE>)`) and answers a generic empty `500`. Nothing reaches the console or the process streams other than ManyForge's own `manyforge...` lines.

### Better Auth configuration

`runtimeOptions()` (`auth-options.ts`) extends `schemaOptions()` without touching anything that affects the schema (`database`, no plugins, no extra models; a test checks that `getMigrations(runtimeOptions)` has nothing to do on a provisioned database). Everything that Better Auth would otherwise take from `NODE_ENV` or `BETTER_AUTH_*` is set explicitly. Better Auth reads `NODE_ENV` once, at import, so a test cannot flip it in-process: `auth-routing.pgtest.ts` runs `node-env.fixture.ts` (one Better Auth built exactly like the manager builds it) in a child process under `NODE_ENV` of `test`, `production`, `development`, `staging` and unset, and requires identical behaviour: the `/api/auth/error` redirect, the hostile-origin `403`, the `__Secure-` cookies and the sign-in limit. Option names were checked against the installed better-auth 1.7.30.

| Option | Value |
| --- | --- |
| `baseURL`, `basePath` | the site origin: the project's canonical site host `https://<slug or s-id>.<siteBase>` (its primary custom domain when it has one; see [Site hosts](api.md#site-hosts)); static, no `allowedHosts`; the instance is rebuilt when the slug changes, `/api/auth` |
| `secret`, `secrets` | the decrypted project secret as `secret` and as `[{version: secret_version, value}]`, so no `BETTER_AUTH_SECRET`/`AUTH_SECRET` is ever consulted |
| `emailAndPassword` | enabled, min 8, max 128, `autoSignIn: true`, no email verification (owner decision) |
| `socialProviders` | enabled provider rows, secrets decrypted, `redirectURI` the full site callback `<siteOrigin>/api/auth/callback/<provider>` |
| `trustedOrigins` | `(request) => [siteOrigin, origin of request.url]`; no wildcard |
| `rateLimit` | enabled, 100 per 10 s, `customStorage` (above), custom rule `/sign-up/email` 5 per 60 s (this *replaces* the built-in 3 per 10 s for that path; the built-in rule still applies to `/sign-in*`, `/change-password`, `/change-email` and any other `/sign-up*` path) |
| `account.encryptOAuthTokens` | `true` |
| `advanced` | `useSecureCookies: false` (Better Auth would prepend `__Secure-` to the `__Host-` name; `Secure` comes from `defaultCookieAttributes`), `cookiePrefix: "__Host-mf_auth"`, `disableCSRFCheck: false`, `disableOriginCheck: false`, `trustedProxyHeaders: false`, `crossSubDomainCookies` off, `ipAddress.ipAddressHeaders: ["x-manyforge-client-ip"]`, `database.validateSchema: true` |
| `telemetry` | `{enabled: false}` |
| `onAPIError` | `{throw: true, errorURL: "/"}`. `throw` stops Better Auth logging errors itself (an `APIError` still becomes its HTTP response, anything else propagates to the manager, see Diagnostics). `errorURL` makes `/api/auth/error` and the OAuth error redirect go to `/?error=...` in every environment; without it Better Auth renders an HTML error page unless `NODE_ENV=production` |
| `logger` | level `info` with only warn/error forwarded to the redacting logger (at `error`, `warn` or `debug` Better Auth also writes some API error messages to its global console logger) |

## Routing

`/api/auth` and `/api/auth/*` are reserved on **both** the site host and the preview host, on the raw request target, before any release or artifact lookup. `/api/authx` is not reserved. A reserved path with an encoded slash or backslash, a dot segment, an empty segment or a control character is invalid, and so is the encoded spelling of the prefix itself (`/api/%61uth/...`), so no spelling reaches an artifact file. On a **site** host an invalid reserved path is `400` whether or not auth is configured. On a **preview** host it is `404` until the request carries a valid preview cookie for a live preview, and `400` after. A valid reserved path answers an empty `404`, and the artifact is never consulted, when auth is not configured or is not enabled and `ready` for the project (a file `api/auth/sign-in/email` in an artifact is unreachable by design).

- **Site host** (`<slug>`, `s-<id>` or the legacy `prj-<uuid>` label under `<siteBase>`): the project is the live one that holds the label. No published release is required.
- **Preview host**: needs a valid `__Host-mf_preview` cookie and a live preview; the project is the preview's. Without them the usual empty `404`. The `mf_token` exchange is not offered on these paths. Everything that belongs to OAuth is `404` here (matched case-insensitively): social sign-in and its callbacks (`/sign-in/social`, `/sign-in/oauth2`, `/callback/*`, `/oauth2/*`), account linking (`/link-social`) and the endpoints that hand out or refresh a provider's tokens or profile (`/get-access-token`, `/refresh-token`, `/account-info`, `/list-accounts`; paths as in better-auth 1.7.30). OAuth works on the site host only.
- Only `GET` and `POST` (else `405`, `Allow: GET, POST`; no `HEAD`, no `OPTIONS`, no CORS).
- **Body:** at most 16 KiB (`413`), a malformed `Content-Length` is `400`, and the read has a 10 s deadline (`408`).
- **The request handed to the auth service is rebuilt**, not forwarded: URL `https://<validated authority><raw path and query>`; only `Content-Type`, `Origin`, `Referer`, `User-Agent`, `Accept`, `Accept-Language`, the `Sec-Fetch-*` headers and `Cookie` are copied (an allowlist, so `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `Authorization` and a client-sent `x-manyforge-client-ip` can never arrive); the `__Host-mf_preview` pair is removed from `Cookie`; `x-manyforge-client-ip` is set by the gateway from the connection's peer address (Bun's `server.requestIP`), or from `X-Forwarded-For` when the peer is in `MANYFORGE_TRUSTED_PROXIES`: the rightmost entry that is not itself a trusted proxy. An unparsable entry makes the gateway use the peer address, so a spoofed or garbled header can only collapse clients onto the proxy's address, never choose one.
- **The response is filtered:** `Set-Cookie` headers whose name does not start with `__Host-mf_auth.` are dropped, `Access-Control-*` is dropped, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` are forced, and previews add `X-Robots-Tag: noindex`.
- `GET /api/auth/mf/config` is answered by ManyForge, not Better Auth: `{"enabled": true, "emailPassword": true, "providers": ["github", ...]}`. Providers are listed only on the site host (empty on a preview). It contains no secrets, client ids or other configuration.

## The signed-in user reaches SSR apps in a header

A dynamic app that wants to know who is signed in does not parse cookies and does not call the auth service itself ([ADR 0014](adr/0014-app-databases.md) B6). The dynamic proxy resolves the session from the request's `Cookie` and passes the result to the app as two headers on every proxied request:

- `x-manyforge-auth-state`: `authenticated`, `anonymous`, `unavailable` or `disabled`. `disabled` means auth is not configured or not enabled and ready for the project; `unavailable` means the resolution was refused (the per-project budget was empty) or failed — the app must treat it as "no session", not retry in a loop.
- `x-manyforge-auth-user`: base64url of `{"userId", "email", "name", "emailVerified", "sessionId", "expiresAt"}`, present **only** when the state is `authenticated`.

The resolution is `AuthRoutes.resolveSession(projectId, cookieHeader, surface)`: Better Auth `api.getSession({headers, query: {disableRefresh: true}})` behind a bounded cache of resolutions keyed by `sha256(session token)`, with a 15 s TTL and never past the session's own `expiresAt`. `disableRefresh: true` keeps SSR resolution strictly read-only: a refresh-due session is returned with its existing expiry and its database `expiresAt` is not extended, while the browser `/api/auth/get-session` route still refreshes and renews the cookie. The cache holds at most 4096 entries per project and 16,384 across the process; least-recently-used entries are evicted, expired entries are released on access or sweep, and disabling or retiring a project drops all of its entries. An in-flight lookup invalidated by sign-out, retirement or a project change cannot repopulate the cache. Fresh cache hits are answered without consuming either token bucket, so SSR polling does not spend a client's interactive auth allowance; a cache miss charges the per-client bucket (10/s) and then the project bucket (50/s), preserving the anti-abuse limits and answering `unavailable` when either is empty. A sign-out through the auth route clears that project's cached resolutions immediately, regardless of cookie spelling, and prevents a late lookup from restoring them. Other revocations that do not pass through sign-out — direct session-row deletion, an administrator revoking sessions, a password/account change, or profile edits — can be reflected as stale for up to the 15 s cache TTL; the cached entry's own `expiresAt` is always enforced. The `__Host-mf_auth.*` cookies are **never forwarded** to the tenant (a tenant can never replay or leak a visitor's session token), and a client cannot spoof the headers: the gateway removes every incoming `x-manyforge-*` header, so the app can trust them because only the gateway can reach it. Sign-in, sign-up and sign-out stay on the browser `/api/auth` with `@manyforge/auth`; the app's server code reads the two headers through `getUser(request)` from `@manyforge/auth/server` ([Reading the signed-in user on the server](#reading-the-signed-in-user-on-the-server)). The headers are **plain, unsigned headers**: `getUser` validates their form, not their origin. Trust the result only when the app is reachable solely through the ManyForge gateway; if the server is also reachable another way (a local dev server, an exposed port or a different proxy), a client can send these headers itself and be treated as any user.

When auth is enabled, dynamic site and preview responses—including `anonymous` and `unavailable` resolutions—are forced to `Cache-Control: private, no-store`; upstream CDN, Cloudflare and surrogate cache directives are removed. This prevents a shared cache from reusing one auth state for another. Operators must not override this policy in a CDN or reverse-proxy configuration. With auth disabled, upstream response caching behavior is unchanged.

## Cookies, CSRF and origins

- Session cookies are `__Host-mf_auth.session_token` (and `dont_remember`, `session_data`): `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, **no `Domain`**, so they are host-only, and the `__Host-` prefix makes the browser refuse any such cookie that has a `Domain` or a path other than `/`, so a sibling host cannot set or shadow them (a `__Secure-` name could be shadowed by a `Domain` cookie). They used to be `__Secure-mf_auth.*`; there is no migration window (auth was never exposed under that name), so older sessions end and users sign in again. The dynamic proxy consumes the cookie for server-side session resolution but never forwards it to tenant code. The site host and each preview host therefore keep separate sessions even though they share the project's one user store (owner decision), and a cookie of one project is never sent to another project's host. The same holds on a preview even though the instance's `baseURL` is the site origin (verified, assumption A2): the host the response arrives on decides, not the base URL.
- Origin checks are Better Auth's own, with `trustedOrigins = [siteOrigin, origin of the request]`. The gateway builds the request URL from the validated host, so the second entry is always this project's own host: a `POST` whose `Origin` is another project, or another preview of the same project, gets `403`. A request without `Origin` and without a session cookie (a non-browser client) is not a CSRF vector and is accepted.

## Rate limits

| Layer | Limit | Key |
| --- | --- | --- |
| Per client (ManyForge), checked first | 10 requests/s, `429` | project and client address (IPv6: the /64) |
| Per project (ManyForge) | 50 requests/s, `429` | project |
| Better Auth default | 100 per 10 s | `<project>:<client ip>\|<path>` |
| Better Auth `/sign-in*`, `/change-password`, `/change-email`, and `/sign-up*` other than below | 3 per 10 s | same |
| `/sign-up/email` (custom rule, replaces the built-in one for this path) | 5 per 60 s | same |

The per-client bucket exists so that one client cannot spend the project's 50 requests per second: a client over its own limit is refused before it takes a project token, so the others keep the allowance. The trade-offs: legitimate users who share an address (a NAT, an office, a mobile carrier) share 10 requests per second, which is ample for sign-in traffic but is a limit; and **behind a reverse proxy without `MANYFORGE_TRUSTED_PROXIES` every client shares the proxy's address**, so the whole project is held to 10 requests per second instead of 50. Both buckets are bounded (16 384 and 4 096 keys) and fail closed: only a bucket that has refilled completely is dropped to make room, and when none can be, a new key is refused. The in-memory buckets are per process and reset on restart.

The client address is the connection's peer unless `MANYFORGE_TRUSTED_PROXIES` names it (then the rightmost forwarded entry that is not a trusted proxy). ADR 0008 requires that setting before customer exposure; startup prints a warning when it is unset. Without a peer address at all (not possible under `Bun.serve`) the gateway sets no header, the ManyForge buckets use one shared key and Better Auth falls back to one shared bucket per path.

## Tests

- `bun run test` includes the unit tests (config, crypto, SCRAM, names, store and migration constraints, and the instance manager's session cache — process and per-project bounds, churn, expired and retired-entry release, late-lookup invalidation, and cache-hit bucket bypass) and prints that the PostgreSQL tests were skipped.
- `bun run test:pg` starts a disposable PostgreSQL container pinned by digest (17 by default; `MANYFORGE_TEST_PG_MAJOR=16` selects PostgreSQL 16, the minimum supported version; the harness checks the server's real version after it starts and fails if it does not match; both digests are in `run-pg-tests.ts`) with a random superuser password, creates a non-superuser `mf_admin` (`CREATEDB CREATEROLE`), runs every `*.pgtest.ts` in `packages/auth-service/src/pg/`, `packages/data-service/src/pg/` ([ManyForge Data](data.md)), `packages/server/src/pg/` and `packages/auth-client/src/pg/` (found by glob; `bun run test:pg <path substring>` runs a subset) and always removes the container, including on failure or interrupt. The server password is passed through the environment, never on a command line, and the container has a random name chosen before it starts. It needs Docker and the selected pinned image available locally: `postgres@sha256:97fb5337…` for PostgreSQL 17 (the default) or the PostgreSQL 16 digest when `MANYFORGE_TEST_PG_MAJOR=16`, both listed in `run-pg-tests.ts`.

The management API is covered twice. `packages/server/src/auth-api.test.ts` (default suite, no PostgreSQL) uses the real store and encryption with a provisioner double (`fakeAuthAdmin`, which mirrors the real one's single-flight, async window before the row exists, fresh re-read, and `failed` recording; it can hold a run open to interleave enable and disable) for access control and the non-oracle `404`, strict bodies, `503 auth_unavailable`, idempotent and failing enables, the deadline, provider validation and the AAD of the stored envelope, and that no response or console output contains the secret; the SDK and MCP suites add their schemas and secret-free outputs. `packages/server/src/pg/auth-api.pgtest.ts` goes through `server.fetch` with the real provisioner, manager and Better Auth: enable then sign-up on the site host, disable (empty `404`, instance and pool retired, checked in `pg_stat_activity`, nothing dropped) and re-enable converging to the same database and users, concurrent and repeated enables leaving one database and one pair of roles, a disable sent while the first enable is still inside its (delayed) preflight, which must end disabled with nothing serving `/api/auth`, a `502` whose body holds no host or credential, a cross-project token that changes and provisions nothing, a provider set through the API showing up in `/mf/config` on the site only and driving a real social sign-in redirect, and the provider secret absent from every response, log, console write and from the SQLite file bytes (only the `mfe1.` envelope is there).

The routing tests (`packages/server/src/pg/auth-routing.pgtest.ts`) go through `server.fetch` with real Better Auth and real databases: host-only cookies, isolation between two projects (including the same email in both), preview gating and the preview cookie never reaching the auth service, origin rejection, rate limits that survive eviction, spoofed `X-Forwarded-For`, config-version rebuilds and eviction (checked in `pg_stat_activity`), `503 auth_busy` under a held lock, SSR resolution incl. cache and sign-out eviction, a real refresh-due session whose database expiry is unchanged by SSR resolution while the browser get-session route renews with a cookie, a check that the runtime options need no migration, forced PostgreSQL errors (a revoked grant, a statement timeout) that must give a generic `500` with nothing on the console, per-client limits, the `NODE_ENV` matrix and the connection-capacity check. `compiled.pgtest.ts` builds the server entry with `bun build --compile`, starts the binary against the container, performs a real sign-up, exercises the error paths (including a `500`), and requires that its stderr holds only `manyforge...` lines and none of the project's secrets. The gateway's own rules (path reservation, header and cookie stripping, body cap, method filter, `Set-Cookie` allowlist, trusted-proxy selection, preview gate, auth-off `404`) are unit tests in `packages/gateway/src/auth-route.test.ts` and run in `bun run test`.

## Browser client (`@manyforge/auth`)

`packages/auth-client` is the package `@manyforge/auth` 0.1.0: the browser side of the routing above, a thin wrapper over Better Auth's vanilla client (`better-auth/client`, pinned to the same 1.7.30 as the server). The built package (`dist/`, ESM plus declarations) has two exports: `@manyforge/auth` for the browser client and `@manyforge/auth/server` for `getUser` (below). Its only runtime dependency is `better-auth` 1.7.30; it has no workspace dependency at runtime, no Node imports in the browser entry, no API keys or secrets to configure, and no database SDK. A test bundles the browser entry with `target: "browser"` and checks that no server module (`pg`, `kysely`, Better Auth's server, database or plugin code) is in the output.

A site project installs it with `npm install @manyforge/auth`. The manifest is set up for public npm publication (`version` 0.1.0, `publishConfig.access: "public"`, `files: ["dist"]` and `prepack: "bun run build"`). To use a local build of the package, run `npm pack` in `packages/auth-client` (its `prepack` runs `rm -rf dist && tsc -p tsconfig.build.json`; the resulting `*.tgz` is gitignored) and install that tarball in the site project.

```ts
import { createAuth } from "@manyforge/auth";

const auth = createAuth(); // options: { credentials?, fetch? }; credentials defaults to "same-origin"
const signedUp = await auth.signUp({ email, password, name }); // { user }; re-reads the session
const signedIn = await auth.signIn({ email, password }); // { user }; re-reads the session
const social = await auth.signInWith("github", { callbackURL: "/account" }); // { url }; navigates the browser
await auth.signOut(); // { success: true }
const { data: session } = await auth.getSession(); // { data: null, error: null } when nobody is signed in
const stop = auth.onSessionChange((session) => render(session)); // call stop() to unsubscribe
const { data: config } = await auth.getConfig(); // { enabled, emailPassword, providers: ["github"] }
```

`createAuth` has no `baseURL`: every request goes to `/api/auth/...` on the page's own origin, with `credentials: "same-origin"` unless overridden. `fetch` is for tests and unusual runtimes; it is called with a relative URL, so it must resolve it itself.

For well-typed calls, every asynchronous method resolves to `{ data, error }` and none rejects; `onSessionChange` is synchronous and returns the unsubscribe function. `error` is `{ code, status }`, where `status` is the HTTP status or `0` when there was no response, and is `null` on success. Success payloads are under `data`: `signUp` and `signIn` put `{ user }` there and re-read the session, `signInWith` puts `{ url }`, `signOut` puts `{ success: true }`, and `getConfig` puts `{ enabled, emailPassword, providers }` (read providers with `(await auth.getConfig()).data?.providers`). For `getSession()` when nobody is signed in the result is `{ data: null, error: null }`; otherwise the result has `data` set on success and `error` set on failure. The session token is an HttpOnly cookie and is never returned; `AuthSession` carries `{ user, session: { id, expiresAt } }` with ISO date strings.

`signInWith(provider, { callbackURL })` accepts `"google"` or `"github"` and a non-empty `callbackURL`. With an options object passed, an unknown provider or an empty `callbackURL` resolves to `invalid_request` with status `0` without sending a request (omitting the options object throws during destructuring). Prerequisites are project auth enabled and ready, the provider enabled for the project through the management API or MCP with its client ID and secret (stored in ManyForge; the app never receives them), and the provider's OAuth app configured with the project's callback URL `<site origin>/api/auth/callback/<provider>`, returned as `callbackUrls.<provider>` by `get_auth_config` (or `getAuth`). `callbackURL` is where the browser returns on the site after the provider callback (for example `/account`), not the provider callback URL itself. `(await auth.getConfig()).data?.providers` lists the enabled providers; social sign-in works on the site host only, not on preview hosts ([Routing](#routing)).

| `error.code` | Meaning |
| --- | --- |
| `invalid_credentials` | wrong email or password (also an unknown email: the server does not distinguish) |
| `email_taken` | sign-up with a registered email (ADR 0008: sign-up reveals this until email verification exists) |
| `invalid_email`, `weak_password` | `INVALID_EMAIL`; password shorter than 8 or longer than 128 |
| `invalid_request` | malformed or invalid input, including a bad address (Better Auth reports it as a validation error), a bad callback URL, or an unknown provider name |
| `provider_unavailable` | the provider is not enabled for the project (`(await auth.getConfig()).data?.providers` lists what is) |
| `forbidden_origin` | the request's `Origin` was rejected (cross-site) |
| `unauthorized` | no valid session for an operation that needs one |
| `rate_limited` | HTTP 429 ([Rate limits](#rate-limits)) |
| `unavailable` | auth is not enabled for this site (empty `404`), or the service is busy or down (`502`/`503`/`504`) |
| `server_error` | any other `5xx` |
| `network` | no response, or a response that was not in the expected shape |
| `unknown` | a Better Auth code this client does not know; the raw code is never passed through |

`onSessionChange` calls back when the session this client observes differs from the last one it observed, the first observation included. It does not call back on subscription (use `getSession()` for the current value), and it also follows Better Auth's own refetches on focus and from other tabs while at least one callback is registered. `signUp` and `signIn` re-read the session after they succeed, so a listener sees the new session without another call. Session updates are ordered: a read or refetch that started before a logout or a newer read cannot overwrite it, and after logout `onSessionChange` does not replay the stale session when a listener resubscribes. An explicit `getSession()` still resolves with its own server response even if a logout happened while it was in flight; only the listener state ignores that stale answer.

### Using it from an Astro site

Astro bundles npm imports in an `<script>` tag of a `.astro` file, so no extra build step is needed. Install the package in the site project with `npm install @manyforge/auth` (or locally from the `npm pack` tarball described above).

```astro
---
// src/pages/login.astro
---
<form id="login">
  <input name="email" type="email" required />
  <input name="password" type="password" required minlength="8" />
  <button>Sign in</button>
  <p id="message" role="alert"></p>
</form>
<button id="github" hidden>Continue with GitHub</button>
<p id="who"></p>

<script>
  import { createAuth } from "@manyforge/auth";

  const auth = createAuth();
  const form = document.querySelector<HTMLFormElement>("#login")!;
  const message = document.querySelector("#message")!;
  const who = document.querySelector("#who")!;
  const github = document.querySelector<HTMLButtonElement>("#github")!;

  const MESSAGES: Record<string, string> = {
    invalid_credentials: "Wrong email or password.",
    rate_limited: "Too many attempts. Try again in a moment.",
  };

  auth.onSessionChange((session) => {
    who.textContent = session ? `Signed in as ${session.user.email}` : "Signed out";
  });
  auth.getSession(); // reports the current state once

  // Show the social button only if the project enabled GitHub.
  auth.getConfig().then(({ data }) => {
    github.hidden = !data?.providers.includes("github");
  });
  github.addEventListener("click", () => auth.signInWith("github", { callbackURL: "/account" }));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const { email, password } = Object.fromEntries(new FormData(form)) as { email: string; password: string };
    const { error } = await auth.signIn({ email, password });
    message.textContent = error ? (MESSAGES[error.code] ?? "Could not sign in.") : "";
  });
</script>
```

The same module works from an island of any framework Astro supports; import `createAuth` once and share the instance, because each instance has its own session state and listeners. Social sign-in works on the site host only, not on preview hosts ([Routing](#routing)), and the callback URL registered with the provider is the one `get_auth_config` returns as `callbackUrls`.

### Reading the signed-in user on the server

`getUser(request)` is the `@manyforge/auth/server` export for Astro SSR and Elysia. It is synchronous (no network, no `await`, no cookie parsing), never throws, and returns the `GatewayUser` the gateway resolved or `null`:

```ts
export type GatewayUser = {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly emailVerified: boolean;
  readonly sessionId: string;
  readonly expiresAt: string; // ISO 8601 UTC instant, always in the future when returned
};
```

It reads `x-manyforge-auth-state` and, only when the state is `authenticated`, `x-manyforge-auth-user` ([The signed-in user reaches SSR apps in a header](#the-signed-in-user-reaches-ssr-apps-in-a-header)). It returns a user only when the state is exactly `authenticated` and the user header is a canonical base64url-encoded JSON object with every field of `GatewayUser` and an `expiresAt` that is a valid ISO instant still in the future; fields it does not know are dropped. It returns `null` for `anonymous`, `unavailable`, `disabled`, a missing, expired or malformed header, and it never throws. Treat `null` as "not signed in" and do not retry in a loop.

**The headers are not signed.** `getUser` validates their form, not their origin. Trust its result only when the app is reachable solely through the ManyForge gateway, which removes every incoming `x-manyforge-*` header and never forwards the `__Host-mf_auth.*` cookies. If the server is also reachable another way (a local dev server, an exposed port or a different proxy), a client can send these headers itself and be treated as any user. No keys, cookies or auth-service calls are needed in the app.

Astro SSR (`src/pages/account.astro`):

```astro
---
import { getUser } from "@manyforge/auth/server";

const user = getUser(Astro.request);
if (!user) return Astro.redirect("/login");
---
<h1>Signed in as {user.email}</h1>
```

Elysia:

```ts
import { Elysia } from "elysia";
import { getUser } from "@manyforge/auth/server";

new Elysia().get("/account", ({ request }) => {
  const user = getUser(request);
  if (!user) return new Response(null, { status: 302, headers: { location: "/login" } });
  return `Signed in as ${user.email}`;
});
```

### Client tests

- `bun run test` runs the unit tests (`errors.test.ts`, `client.test.ts`, `server.test.ts` and `package.test.ts` — `getUser` header validation and null cases, and the package manifest's exports, files, runtime dependency and `prepack`) and `browser-build.test.ts`, which builds the browser entry (`src/index.ts`) for the browser and fails on any server module, Node import or package outside Better Auth's client and its dependencies; a negative control bundles Better Auth's server entry and requires the check to flag it.
- `bun run test:pg` also runs `packages/auth-client/src/pg/client.pgtest.ts` against the real in-process server (`server.fetch`) on a disposable PostgreSQL: a `fetch` shim acts as a browser page on a site host (relative URLs, a cookie jar, `Origin` on non-GET requests) and covers sign-up, session, sign-out, typed errors (wrong password, duplicate email, rate limit, disabled auth), `getConfig` with and without a provider, `signInWith`, and `onSessionChange`.
