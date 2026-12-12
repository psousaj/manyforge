# ManyForge Auth: storage, keys and provisioning

Implements the storage layer of [ADR 0008](adr/0008-project-auth-and-data-baas.md) (package `@manyforge/auth-service`). There are no routes, gateway integration or client yet. Nothing here is exposed to customers.

## Configuration

`loadAuthConfig(env)` is all-or-nothing. With neither `MANYFORGE_AUTH_DATABASE_URL` nor `MANYFORGE_AUTH_KEY` set, auth stays off. If either is set, both must be valid. Unknown `MANYFORGE_AUTH_*` names are rejected, and error messages never contain values.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_AUTH_DATABASE_URL` | `postgres://` URL of the platform admin role (see the admin role rules below). Requires PostgreSQL 16 or newer. Only `sslmode` is accepted as a query parameter. **A host that is not loopback (`localhost`, `127.0.0.0/8`, `::1`) requires `sslmode=verify-full`**: the link carries the admin credentials and every tenant secret, so it must be encrypted and authenticated. Loopback may omit it. |
| `MANYFORGE_AUTH_KEY` | Hex, at least 32 bytes. See key management. |
| `MANYFORGE_TRUSTED_PROXIES` | Optional. Comma-separated IP literals of reverse proxies whose forwarded client address may be trusted. Customer exposure requires it (ADR 0008). |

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

## Tests

- `bun run test` includes the unit tests (config, crypto, SCRAM, names, store and migration constraints) and prints that the PostgreSQL tests were skipped.
- `bun run test:pg` starts a disposable PostgreSQL 17 container pinned by digest with a random superuser password, creates a non-superuser `mf_admin` (`CREATEDB CREATEROLE`), runs every `packages/auth-service/src/pg/*.pgtest.ts` (found by glob) and always removes the container, including on failure or interrupt. The server password is passed through the environment, never on a command line, and the container has a random name chosen before it starts. It needs Docker and the local `postgres@sha256:97fb5337…` image.
