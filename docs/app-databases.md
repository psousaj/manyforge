# App databases (per-project PostgreSQL for dynamic workloads)

Implements [ADR 0014](adr/0014-app-databases.md): package `@manyforge/app-database`, migration `0018_project_app_databases`, the platform image and the gate of [docs/deploy-docker.md](deploy-docker.md#platform-postgresql-the-database-gate-and-manyforge-auth). A project's dynamic workload (Astro SSR, Elysia) gets, on request, a production database and a preview database; it receives only `DATABASE_URL`.

## Names, role and database

| Scope | Database and role | Notes |
| --- | --- | --- |
| production | `mfp_<h>` | `<h>` is the project's uuid without dashes |
| preview | `mfp_<h>_pv` | its own data: previews never share rows with production |

The role is `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5`, owns the database, and has per-database defaults `statement_timeout=30s`, `idle_in_transaction_session_timeout=60s`, `temp_file_limit=64MB`. The database is created from `template0` (UTF8). `PUBLIC` has no privilege on it; `mf_admin` keeps `CONNECT`. Every identifier is derived from the canonical project id and the scope and validated against `^mfp_[0-9a-f]{32}(_pv)?$` before it is quoted.

The password is `randomBytes(32)` as base64url, sent to PostgreSQL only as a SCRAM-SHA-256 verifier and stored in SQLite sealed with `MANYFORGE_SECRETS_KEY` (HKDF info `mf-appdb-v1`, AAD `projectId|project_app_databases.password_enc:<scope>|keyVersion`). The connection URL is `postgres://mfp_<h>:<password>@<gate ip>:5432/mfp_<h>?sslmode=disable`, built in memory with the gate's IP literal (`MANYFORGE_APP_DATABASE_ADDRESS`).

## Control-plane state (`project_app_databases`)

Primary key `(project_id, scope)`. The row is the **intent**: it exists, with its sealed password, before PostgreSQL is touched. `state` is `provisioning`, `ready`, `failed` or `suspended`; `failure_reason` is one of a fixed list of codes (`postgres_unreachable`, `secrets_unreadable`, `roles_failed`, `database_failed`, `database_grants_failed`, `settings_failed`, `login_probe_failed`, `preexisting_state_unsafe`, `finalize_failed`), never a message. `secret_version` only grows and moves whenever the password does. Triggers: rows are never deleted (`deleted_at` is a tombstone nothing writes yet), identity never moves, time and `secret_version` never go back, and state changes follow fixed edges. The status writes are compare-and-set.

## The provisioner

`AppDatabaseProvisioner` reuses the auth package's trusted connection (search path pinned to `pg_catalog, pg_temp`, `createrole_self_grant` overridden), the admin preflight (`checkAdminRole`) and the intent-first, advisory-lock pattern (lock namespace `manyforge-appdb:<project>:<scope>`, bounded wait). A run:

1. **Role.** Created and marked (`COMMENT ON ROLE` with `manyforge-appdb:v1:<project>:<scope>:<role>`) in one transaction. A role of the name without that marker is **never adopted** (`preexisting_state_unsafe`), nor is a marked one that became a member of another role or that someone else became a member of. A marked role's foreign settings and expiry are repaired. The verifier is applied and the attributes verified.
2. **Database.** `GRANT <role> TO CURRENT_USER WITH INHERIT FALSE, SET TRUE` for the run only, `CREATE DATABASE ... OWNER <role> TEMPLATE template0 ENCODING 'UTF8'`. An existing database the role does not own is unsafe.
3. **ACL.** As the owner: `REVOKE ALL ... FROM PUBLIC`, `GRANT CONNECT ... TO mf_admin`; any other grantee is unsafe. The `SET` grant is then taken back (always, also after a failure) and verified.
4. **Settings.** The per-database defaults.
5. **Login probe.** A real login as the tenant through the gate's address. A database is `ready` only if that works.

**Nothing here drops a database or a role.** A failed run records a fixed code and a later run (or `reconcile()` at startup) converges. Recovery of any non-ready intent drains and verifies existing sessions of its managed role before applying the stored verifier; this is required because rotation's durable intent outlives its in-memory request. Runs are serialised in a process (one admin connection; the second admin connection is the quota watcher's), concurrent calls for one database share a run, and across processes the advisory lock serialises them.

## Quotas

The defaults are 1 GiB per database and 10 GiB total. Creation reserves the quota for every missing scope and is refused if configured quotas exceed the total (`total`), estimated measured database usage plus the new quota exceed the total (`measured_usage`), or free space on the PostgreSQL data volume (the control plane has a read-only mount and calls only `statfs`; it never reads database files) is below the configured runtime free-disk floor (`disk_floor`). Recovery repeats the physical free-space-floor check immediately before allocating a missing database and reports the same `disk_floor` reason; repairs which allocate nothing do not need that headroom. These reasons are distinct from unverified PostgreSQL connection capacity (`postgres_connections`). Every five minutes the watcher records `pg_database_size` for every live intent, including failed lifecycle rows; a single measurement failure does not stop later rows. `measurementStale` is true when the last successful size is absent or more than ten minutes old, and each measurement failure raises an operator alert. `quotaWarning` is true at 80%. At the quota, the watcher persists suspension intent, alters the role to `NOLOGIN`, terminates and verifies its active backends, and reapplies those controls on later passes. The underlying lifecycle state and fixed failure reason are retained separately during suspension. Only an operator can raise the quota. If the measured size is then strictly below the raised quota, a previously ready row is reopened only after role verification; an unfinished row first applies its stored verifier and passes a gate login probe, and remains unavailable if convergence fails. Legacy suspended rows migrate as unfinished provisioning intents so recovery proves the stored credential before restoring access.

`POST /v1/projects/:id/database/quota` is an operator-only route with `{scope, quotaBytes}`; the SDK exposes `setDatabaseQuota`. `get_database` and the project runtime status carry `quotaWarning`.

## Rotation

**Rotation** (`rotate`) is intent-first: the new sealed password is stored (`secret_version + 1`, state `provisioning`), then applied and verified. If it fails or the process dies, the stored password is the one the next run applies. Only a `ready` or `failed` database can be rotated. The password is never returned by any surface.

The management call (`POST /v1/projects/:id/database/rotate`, `rotate_database_password`) waits for production recycling or preview restarts. `200` means every running instance adopted the new credential. `202` with top-level `state: "converging"` (`Retry-After`) means the credential already changed but at least one workload still uses the previous version: wait, then poll `GET /v1/projects/:id/database` (`get_database`, read-only) until that scope's `convergence` is `converged` or `not_running`. `504 app_database_provisioning_timeout` is an unknown outcome: the request stopped waiting, but the durable rotation may have committed and the old credential may already be revoked. Poll the same read-only route after `Retry-After`; **never repeat the rotation just to check status**, because a second rotation replaces the password again and restarts workloads. `convergence` describes workload versions only; do not treat it alone as independent proof of PostgreSQL-side credential revocation.

Per scope, `state` is the provisioning lifecycle (`provisioning`, `ready`, `failed`, `suspended`) while `convergence` (`converged`, `converging`, `not_running`) says whether running workloads use the current credential version. `measurementStale` is the separate signal for the last size measurement. Managed-resource intent is distinct from credential readiness: startup and new guest creation gate every scope with managed intent on PostgreSQL capacity and a validated current credential snapshot, including workloads that do not declare `DATABASE_URL`; projects with no managed database intent retain existing startup behavior. An unready credential does not discard a durable preview retry. Readiness waits settle as ready, unavailable, or shutdown-cancelled, so teardown cannot strand startup reconciliation. If a release changes while recovery waits, recovery rechecks the current release under its rollout lock instead of starting the stale digest.

## Tests

`bun test packages/app-database packages/storage` (unit). `bun run test:pg app-database` (stock PostgreSQL) and `bun run test:pg:socket` (the real `deploy/postgres` image and its `pg_hba.conf`) run `packages/app-database/src/pg/provisioner.pgtest.ts`: attributes, idempotency, concurrency, quota suspend/resume, PUBLIC revoked, dirty-state refusal with nothing dropped, rotation, the canary (the password is in no result, report, SQLite column or `pg_authid`), and, on the platform image, `sameuser` denial.
