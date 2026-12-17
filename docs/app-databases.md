# App databases (per-project PostgreSQL for dynamic workloads)

Implements [ADR 0014](adr/0014-app-databases.md): package `@manyforge/app-database`, migration `0018_project_app_databases`, the platform image and the gate of [docs/deploy-docker.md](deploy-docker.md#platform-postgresql-the-database-gate-and-manyforge-auth). A project's dynamic workload (Astro SSR, Elysia) gets, on request, **one database** with one login role; it receives only `DATABASE_URL`. Previews and production use the same database and the same credentials (see [the first publish](#the-first-publish-empties-the-database-once)). The scope was cut to this by the owner on 2026-12-17 ([ADR 0014, amendment](adr/0014-app-databases.md)).

## Names, role and database

| Scope | Database and role | Notes |
| --- | --- | --- |
| production | `mfp_<h>` | `<h>` is the project's uuid without dashes; previews use it too |

There is no preview database and no `scope` in any request or tool: the API reports it under `production`.

The role is `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5`, owns the database, and has per-database defaults `statement_timeout=30s`, `idle_in_transaction_session_timeout=60s`, `temp_file_limit=64MB`. The database is created from `template0` (UTF8). `PUBLIC` has no privilege on it; `mf_admin` keeps `CONNECT`. Every identifier is derived from the canonical project id and the scope and validated against `^mfp_[0-9a-f]{32}$` before it is quoted.

The password is `randomBytes(32)` as base64url, sent to PostgreSQL only as a SCRAM-SHA-256 verifier and stored in SQLite sealed with `MANYFORGE_SECRETS_KEY` (HKDF info `mf-appdb-v1`, AAD `projectId|project_app_databases.password_enc:<scope>|keyVersion`). The connection URL is `postgres://mfp_<h>:<password>@<gate ip>:5432/mfp_<h>?sslmode=disable`, built in memory with the gate's IP literal (`MANYFORGE_APP_DATABASE_ADDRESS`).

## Control-plane state (`project_app_databases`)

Primary key `(project_id, scope)` (the scope is always `production`). The row is the **intent**: it exists, with its sealed password, before PostgreSQL is touched. `state` is `provisioning`, `ready`, `failed` or `suspended`; `failure_reason` is one of a fixed list of codes (`postgres_unreachable`, `secrets_unreadable`, `roles_failed`, `database_failed`, `database_grants_failed`, `settings_failed`, `login_probe_failed`, `preexisting_state_unsafe`, `finalize_failed`), never a message. `secret_version` only grows and moves whenever the password does. Triggers: identity never moves, time and `secret_version` never go back, and state changes follow fixed edges. A row is deleted only by `drop`, after its database and role are gone (migration `0024_app_database_single_scope` removed the no-delete trigger). The status writes are compare-and-set.

## The provisioner

`AppDatabaseProvisioner` reuses the auth package's trusted connection (search path pinned to `pg_catalog, pg_temp`, `createrole_self_grant` overridden), the admin preflight (`checkAdminRole`) and the intent-first, advisory-lock pattern (lock namespace `manyforge-appdb:<project>:<scope>`, bounded wait). A run:

1. **Role.** Created and marked (`COMMENT ON ROLE` with `manyforge-appdb:v1:<project>:<scope>:<role>`) in one transaction. A role of the name without that marker is **never adopted** (`preexisting_state_unsafe`), nor is a marked one that became a member of another role or that someone else became a member of. A marked role's foreign settings and expiry are repaired. The verifier is applied and the attributes verified.
2. **Database.** `GRANT <role> TO CURRENT_USER WITH INHERIT FALSE, SET TRUE` for the run only, `CREATE DATABASE ... OWNER <role> TEMPLATE template0 ENCODING 'UTF8'`. An existing database the role does not own is unsafe.
3. **ACL.** As the owner: `REVOKE ALL ... FROM PUBLIC`, `GRANT CONNECT ... TO mf_admin`; any other grantee is unsafe. The `SET` grant is then taken back (always, also after a failure) and verified.
4. **Settings.** The per-database defaults.
5. **Login probe.** A real login as the tenant through the gate's address. A database is `ready` only if that works.

**Provisioning never drops anything.** A failed run records a fixed code and a later run (or `reconcile()` at startup) converges. Only the two operations below drop, and each does it on purpose. Runs are serialised in a process (one admin connection; the second admin connection is the quota watcher's), concurrent calls for one database share a run, and across processes the advisory lock serialises them.

## The first publish empties the database once

> **Destructive, one-time, by design.** Previews and production share the project's one database, so whatever previews wrote is in it when the project goes live. On the project's **first publish to production** (the project has never had a release), ManyForge stops the project's previews and **wipes the database before the production instance starts**. The production instance then starts on an empty database and the app creates its own schema (it runs its migrations at boot). Nothing a preview wrote survives. Agents and customers must be told before the first publish.

How it works, and what it does not do:

- **Wipe** is `AppDatabaseProvisioner.reset`: the database is dropped (`DROP DATABASE ... WITH (FORCE)`, which also ends any session still in it) and created again by the same convergence a new database gets: the same name, the same owner role and password, the same ACL (`PUBLIC` has nothing, `mf_admin` holds `CONNECT`) and the same per-database settings, followed by a real tenant login through the gate. The role is not recreated. The row is `provisioning` while it runs, so no workload is handed the credential meanwhile; a crash leaves it `provisioning` and `reconcile()` at startup converges it (it never wipes). A suspended database is refused, and so is anything whose role marker or owner is not provably this project's.
- **When**: only `publish` of a project with **no release at all** (any artifact kind). That is derived from the release store, not from a flag: the release pointer move is the only go-live, so a publish that fails before it (a failed wipe, a health gate that fails, a crash) leaves the project with no release and the next publish wipes again, and a crash after it leaves a release and nothing wipes again. A retry can therefore never skip the wipe before go-live and never wipe after it.
- **Never again**: a later publish, a rollback, an environment apply, a recycle, a restart or reconciliation never touch the data. **Rollback never wipes.**
- **Order**: previews of the project are stopped (retired) first, then the wipe, then the production instance starts. A failed wipe fails the publish before anything starts (`503 app_database_reset_failed`, `Retry-After`; nothing went live; publish again).
- **Known window**: a preview created between the wipe and the pointer move can write to the database; its rows survive into production. Previews are not blocked during a publish. Do not create previews while a first publish runs.
- A project with **no database** at its first publish has nothing to wipe and the publish proceeds.

## Quotas

The defaults are 1 GiB per database and 10 GiB total. Creation reserves the quota and is refused if that would exceed the total or if free space on the PostgreSQL data volume (the control plane has a read-only mount and calls only `statfs`; it never reads database files) is below the configured runtime free-disk floor. Every five minutes the watcher records `pg_database_size` for every live intent, including failed lifecycle rows; a single measurement failure does not stop later rows. `measurementStale` is true when the last successful size is absent or more than ten minutes old, and each measurement failure raises an operator alert. `quotaWarning` is true at 80%.

At the quota the watcher persists the suspension, alters the role to `NOLOGIN`, terminates and verifies its active backends, reapplies those controls on later passes and logs an alert (`manyforge-appdb: ALERT database over quota, suspended ...`). An operator who lowers the quota to or below the measured size suspends the database at once, the same way, without waiting for the next pass. **There is no automatic resume**, not even when the database later measures under the quota. Lifting a suspension is a manual, operator-only action: raise the quota with `POST /v1/projects/:id/database/quota` (`{ "quotaBytes": ... }`; the SDK's `setDatabaseQuota`) above the measured size (a quota that does not exceed it leaves the database suspended), which sets and verifies `LOGIN` and returns the row to `ready`. Then republish or restart the app so its pool reconnects.

`get_database` and the project runtime status carry `quotaWarning`.

## Deleting the database

`DELETE /v1/projects/:id/database` (operator only; `204`; the SDK's `deleteDatabase`; no MCP tool, agents do not delete data) runs `AppDatabaseProvisioner.drop`: the row is suspended first (no workload is handed the credential, nothing re-provisions it), the role is set `NOLOGIN`, the database is dropped with `FORCE`, the role is dropped and the row is deleted. It is **destructive and irreversible**. It refuses a role or database that is not provably this project's (marker, owner). A repeated call finishes an interrupted one; a project with no database is `404`. [Project deletion](api.md#project-deletion) (`DELETE /v1/projects/:id`) calls this same `drop` as its `database` step (a project with no database is simply skipped, a `404` from `drop` counts as done), so deleting a project removes its database and role with it; the other project databases are never touched.

Operators who upgrade from a build that created preview databases: migration `0024` deletes the `preview` rows, but their PostgreSQL objects stay. List them with `SELECT datname FROM pg_database WHERE datname LIKE 'mfp\\_%\\_pv'` and drop each database and its same-named role by hand (`DROP DATABASE ... WITH (FORCE)`, then `DROP ROLE ...`).

The password is never returned by any surface. There is no password rotation: nothing in the API changes a database's password.

`state` is the provisioning lifecycle (`provisioning`, `ready`, `failed`, `suspended`). `measurementStale` is the separate signal for the last size measurement.

## Tests

`bun test packages/app-database packages/storage` (unit). `bun run test:pg app-database` (stock PostgreSQL) and `bun run test:pg:socket` (the real `deploy/postgres` image and its `pg_hba.conf`) run `packages/app-database/src/pg/provisioner.pgtest.ts`: attributes, idempotency, concurrency, quota suspend and manual resume, PUBLIC revoked, dirty-state refusal with nothing dropped, the go-live wipe (`reset`: data and schema gone, the role still connects only to its own database, crash and repeat), `drop`, the canary (the password is in no result, report, SQLite column or `pg_authid`), and, on the platform image, `sameuser` denial.
