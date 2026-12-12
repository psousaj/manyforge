# ManyForge Auth: storage, keys, provisioning and routing

Implements [ADR 0008](adr/0008-project-auth-and-data-baas.md) (package `@manyforge/auth-service`, the gateway's `auth-route.ts` and the server wiring): per-project storage and provisioning, the instance manager that runs one Better Auth per active project, and the routing of `/api/auth/*` on site and preview hosts. There is no management API (enable, providers) and no client SDK yet, so a project is only provisioned by calling the provisioner directly. Nothing here is exposed to customers.

## Configuration

`loadAuthConfig(env)` is all-or-nothing. With neither `MANYFORGE_AUTH_DATABASE_URL` nor `MANYFORGE_AUTH_KEY` set, auth stays off. If either is set, both must be valid. Unknown `MANYFORGE_AUTH_*` names are rejected, and error messages never contain values.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_AUTH_DATABASE_URL` | `postgres://` URL of the platform admin role (see the admin role rules below). Requires PostgreSQL 16 or newer. Only `sslmode` is accepted as a query parameter. **A host that is not loopback (`localhost`, `127.0.0.0/8`, `::1`) requires `sslmode=verify-full`**: the link carries the admin credentials and every tenant secret, so it must be encrypted and authenticated. Loopback may omit it. |
| `MANYFORGE_AUTH_KEY` | Hex, at least 32 bytes. See key management. |
| `MANYFORGE_TRUSTED_PROXIES` | Optional. Comma-separated IP literals of reverse proxies whose forwarded client address may be trusted. Customer exposure requires it (ADR 0008). Alone it does not turn auth on. |

These are read by the server's `loadConfig` (they are in its known-settings list, so a typo in any `MANYFORGE_AUTH_*` name still fails startup). Without them ManyForge Auth is off: `/api/auth/*` answers an empty `404` and no PostgreSQL connection is made. With them, startup creates the provisioner and the instance manager, checks the PostgreSQL connection capacity (below), binds, and then runs `reconcile()` in the background. Startup also refuses to run when any of `BETTER_AUTH_TELEMETRY`, `BETTER_AUTH_TRUSTED_ORIGINS`, `BETTER_AUTH_SECRET`, `AUTH_SECRET` or `BETTER_AUTH_SECRETS` is set (even to a value), because Better Auth reads them in addition to its options: the first two would override the explicit settings below, and the secret variables would be a second, process-wide source of key material next to each project's own secret. Error messages name the variables, never their values.

The admin role is checked every time provisioning runs. Provisioning refuses (`admin_role_unsafe`) without creating or changing anything if the role:

- is a superuser, has `BYPASSRLS`, or lacks `CREATEDB` or `CREATEROLE`;
- is a member, directly or indirectly, of any superuser or `BYPASSRLS` role (for example `GRANT postgres TO admin`);
- is a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`;
- is connected through `SET ROLE` (`session_user <> current_user`).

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

Status writes are compare-and-set: `provisioning` -> `ready` or `failed`, `failed` -> `provisioning` before a retry, and `ready` -> `ready` for an upgrade; a stale writer cannot overwrite a newer state. On success the row is `ready` at the current `AUTH_SCHEMA_VERSION`. On error a `provisioning` row becomes `failed` with a fixed reason code (for example `database_failed`), never an error message. **A failed upgrade of a previously `ready` row does not flip it**: it stays `ready` and usable at its last-known-good version, and the failure is reported to the caller (and `onFailure`) and retried by the next `reconcile()`. `reconcile()` re-drives every enabled row that is `provisioning`, `failed` or provisioned by an older schema version, and is meant to run at startup. Disabling auth sets `enabled = 0` and drops nothing; the provisioner never drops a database, schema or role. The credential getters return nothing unless the project is enabled and `ready`.

Control-plane state lives in SQLite migration `0005_project_auth` (`project_auth`, `project_auth_providers`), accessed through `ProjectAuthStore`. `project_auth` rows are never deleted, their identity never changes and their version counters (`schema_version`, `config_version`, `secret_version`, `key_version`) never decrease; provider rows can be removed to unlink a provider. `CHECK` constraints enforce the name derivation and the encrypted-envelope shape. `updated_at` is only constrained to be at least `created_at`; the store additionally keeps it from moving backwards.

### PostgreSQL operator notes

- Roles created by `CREATEROLE` are not given `SET`/`INHERIT` on themselves; the provisioner grants the admin `SET` (no inheritance) on each owner role to create databases and run migrations as it.
- `PUBLIC` keeps `CONNECT` on the maintenance database (`postgres`) and `template1` unless you revoke it. A runtime role can connect there but sees no tenant data. Revoking `CONNECT` on those databases from `PUBLIC` is recommended hardening.
- Per-project connection and request quotas are required before customer exposure (ADR 0008).
- The platform PostgreSQL needs its own backup, restore and upgrade policy: see issue #17.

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
- **Startup check.** Ordinary roles must be able to hold `24 * 3` instance connections, the provisioner's admin pool (`4`) and the owner-role connection each running provision opens (`4`), plus `5` of operator headroom: **85 usable connections** (`MIN_AVAILABLE_CONNECTIONS`). "Usable" is `max_connections - superuser_reserved_connections - reserved_connections`, because neither reservation can be used by these roles; startup reads all three settings from the server, so the `max_connections` it effectively requires is 85 plus the two reservations (88 with PostgreSQL's defaults of 3 and 0). Startup refuses to run with less and the error says which numbers fell short. An unreachable PostgreSQL is only a warning (static hosting must not depend on it); auth requests answer `503` until it is back, and the capacity check is not repeated.
- **Limits.** Better Auth's counters live in a process-wide store keyed `<projectId>:<ip>|<path>`, so evicting and rebuilding an instance never resets them (bounded at 100 000 counters, and it fails closed: a live counter is never evicted to make room, so a flood of distinct keys cannot reset the limit of the key it wants to abuse; when the table is full of live counters a request with a *new* key is denied until some expire). In front of Better Auth there are two token buckets, both answering `429` with `Retry-After: 1`: one per (project, client address) at 10 requests per second, checked first, and one per project at 50 per second. See [Rate limits](#rate-limits).
- **Diagnostics** pass through a redacting logger: only warnings and errors, no connection strings, long token-like strings or control characters, error arguments reduced to their class and SQLSTATE, and a message that is not a string (Better Auth does not guarantee one) is coerced rather than crashing the logger. An error that is not an API error (a PostgreSQL failure, a statement timeout) is not logged by Better Auth at all: it propagates to the manager, which logs one line (`auth handler failed (<class> <SQLSTATE>)`) and answers a generic empty `500`. Nothing reaches the console or the process streams other than ManyForge's own `manyforge...` lines.

### Better Auth configuration

`runtimeOptions()` (`auth-options.ts`) extends `schemaOptions()` without touching anything that affects the schema (`database`, no plugins, no extra models; a test checks that `getMigrations(runtimeOptions)` has nothing to do on a provisioned database). Everything that Better Auth would otherwise take from `NODE_ENV` or `BETTER_AUTH_*` is set explicitly. Better Auth reads `NODE_ENV` once, at import, so a test cannot flip it in-process: `auth-routing.pgtest.ts` runs `node-env.fixture.ts` (one Better Auth built exactly like the manager builds it) in a child process under `NODE_ENV` of `test`, `production`, `development`, `staging` and unset, and requires identical behaviour: the `/api/auth/error` redirect, the hostile-origin `403`, the `__Secure-` cookies and the sign-in limit. Option names were checked against the installed better-auth 1.7.30.

| Option | Value |
| --- | --- |
| `baseURL`, `basePath` | the site origin `https://prj-<uuid>.<siteBase>` (static, no `allowedHosts`), `/api/auth` |
| `secret`, `secrets` | the decrypted project secret as `secret` and as `[{version: secret_version, value}]`, so no `BETTER_AUTH_SECRET`/`AUTH_SECRET` is ever consulted |
| `emailAndPassword` | enabled, min 8, max 128, `autoSignIn: true`, no email verification (owner decision) |
| `socialProviders` | enabled provider rows, secrets decrypted, `redirectURI` the full site callback `<siteOrigin>/api/auth/callback/<provider>` |
| `trustedOrigins` | `(request) => [siteOrigin, origin of request.url]`; no wildcard |
| `rateLimit` | enabled, 100 per 10 s, `customStorage` (above), custom rule `/sign-up/email` 5 per 60 s (this *replaces* the built-in 3 per 10 s for that path; the built-in rule still applies to `/sign-in*`, `/change-password`, `/change-email` and any other `/sign-up*` path) |
| `account.encryptOAuthTokens` | `true` |
| `advanced` | `useSecureCookies: true`, `cookiePrefix: "mf_auth"`, `disableCSRFCheck: false`, `disableOriginCheck: false`, `trustedProxyHeaders: false`, `crossSubDomainCookies` off, `ipAddress.ipAddressHeaders: ["x-manyforge-client-ip"]`, `database.validateSchema: true` |
| `telemetry` | `{enabled: false}` |
| `onAPIError` | `{throw: true, errorURL: "/"}`. `throw` stops Better Auth logging errors itself (an `APIError` still becomes its HTTP response, anything else propagates to the manager, see Diagnostics). `errorURL` makes `/api/auth/error` and the OAuth error redirect go to `/?error=...` in every environment; without it Better Auth renders an HTML error page unless `NODE_ENV=production` |
| `logger` | level `info` with only warn/error forwarded to the redacting logger (at `error`, `warn` or `debug` Better Auth also writes some API error messages to its global console logger) |

## Routing

`/api/auth` and `/api/auth/*` are reserved on **both** the site host and the preview host, on the raw request target, before any release or artifact lookup. `/api/authx` is not reserved. A reserved path with an encoded slash or backslash, a dot segment, an empty segment or a control character is invalid, and so is the encoded spelling of the prefix itself (`/api/%61uth/...`), so no spelling reaches an artifact file. On a **site** host an invalid reserved path is `400` whether or not auth is configured. On a **preview** host it is `404` until the request carries a valid preview cookie for a live preview, and `400` after. A valid reserved path answers an empty `404`, and the artifact is never consulted, when auth is not configured or is not enabled and `ready` for the project (a file `api/auth/sign-in/email` in an artifact is unreachable by design).

- **Site host** (`prj-<uuid>.<siteBase>`): the project is the one in the host label. No published release is required.
- **Preview host**: needs a valid `__Host-mf_preview` cookie and a live preview; the project is the preview's. Without them the usual empty `404`. The `mf_token` exchange is not offered on these paths. Everything that belongs to OAuth is `404` here (matched case-insensitively): social sign-in and its callbacks (`/sign-in/social`, `/sign-in/oauth2`, `/callback/*`, `/oauth2/*`), account linking (`/link-social`) and the endpoints that hand out or refresh a provider's tokens or profile (`/get-access-token`, `/refresh-token`, `/account-info`, `/list-accounts`; paths as in better-auth 1.7.30). OAuth works on the site host only.
- Only `GET` and `POST` (else `405`, `Allow: GET, POST`; no `HEAD`, no `OPTIONS`, no CORS).
- **Body:** at most 16 KiB (`413`), a malformed `Content-Length` is `400`, and the read has a 10 s deadline (`408`).
- **The request handed to the auth service is rebuilt**, not forwarded: URL `https://<validated authority><raw path and query>`; only `Content-Type`, `Origin`, `Referer`, `User-Agent`, `Accept`, `Accept-Language`, the `Sec-Fetch-*` headers and `Cookie` are copied (an allowlist, so `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `Authorization` and a client-sent `x-manyforge-client-ip` can never arrive); the `__Host-mf_preview` pair is removed from `Cookie`; `x-manyforge-client-ip` is set by the gateway from the connection's peer address (Bun's `server.requestIP`), or from `X-Forwarded-For` when the peer is in `MANYFORGE_TRUSTED_PROXIES`: the rightmost entry that is not itself a trusted proxy. An unparsable entry makes the gateway use the peer address, so a spoofed or garbled header can only collapse clients onto the proxy's address, never choose one.
- **The response is filtered:** `Set-Cookie` headers whose name does not start with `__Secure-mf_auth.` are dropped, `Access-Control-*` is dropped, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` are forced, and previews add `X-Robots-Tag: noindex`.
- `GET /api/auth/mf/config` is answered by ManyForge, not Better Auth: `{"enabled": true, "emailPassword": true, "providers": ["github", ...]}`. Providers are listed only on the site host (empty on a preview). It contains no secrets, client ids or other configuration.

## Cookies, CSRF and origins

- Session cookies are `__Secure-mf_auth.session_token` (and `dont_remember`): `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, **no `Domain`**, so they are host-only. The site host and each preview host therefore keep separate sessions even though they share the project's one user store (owner decision), and a cookie of one project is never sent to another project's host. The same holds on a preview even though the instance's `baseURL` is the site origin (verified, assumption A2): the host the response arrives on decides, not the base URL.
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

- `bun run test` includes the unit tests (config, crypto, SCRAM, names, store and migration constraints) and prints that the PostgreSQL tests were skipped.
- `bun run test:pg` starts a disposable PostgreSQL 17 container pinned by digest with a random superuser password, creates a non-superuser `mf_admin` (`CREATEDB CREATEROLE`), runs every `*.pgtest.ts` in `packages/auth-service/src/pg/` and `packages/server/src/pg/` (found by glob) and always removes the container, including on failure or interrupt. The server password is passed through the environment, never on a command line, and the container has a random name chosen before it starts. It needs Docker and the local `postgres@sha256:97fb5337…` image.

The routing tests (`packages/server/src/pg/auth-routing.pgtest.ts`) go through `server.fetch` with real Better Auth and real databases: host-only cookies, isolation between two projects (including the same email in both), preview gating and the preview cookie never reaching the auth service, origin rejection, rate limits that survive eviction, spoofed `X-Forwarded-For`, config-version rebuilds and eviction (checked in `pg_stat_activity`), `503 auth_busy` under a held lock, a check that the runtime options need no migration, forced PostgreSQL errors (a revoked grant, a statement timeout) that must give a generic `500` with nothing on the console, per-client limits, the `NODE_ENV` matrix and the connection-capacity check. `compiled.pgtest.ts` builds the server entry with `bun build --compile`, starts the binary against the container, performs a real sign-up, exercises the error paths (including a `500`), and requires that its stderr holds only `manyforge...` lines and none of the project's secrets. The gateway's own rules (path reservation, header and cookie stripping, body cap, method filter, `Set-Cookie` allowlist, trusted-proxy selection, preview gate, auth-off `404`) are unit tests in `packages/gateway/src/auth-route.test.ts` and run in `bun run test`.
