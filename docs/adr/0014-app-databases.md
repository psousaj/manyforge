# ADR 0014 — Per-project app databases for dynamic workloads
Status: Accepted (owner decisions in the app-database planning session). Implemented in blocks B1 (Compose, `deploy/postgres`, `deploy/pg-gate`, configuration), B4 (provisioning), B5 (surfaces and supervisor), B6 (signed-in user for SSR apps) and B7 (quotas). Not part of this change and owned by the coordinator: B2 (BoxLite `privateAddresses` and the KVM network spike), B3 (turning auth on in production) and B8 (end-to-end on the OVH host).

This builds on [ADR 0008](0008-project-auth-and-data-baas.md) (the platform PostgreSQL and the per-project `mfa_`/`mfd_` databases) and [ADR 0012](0012-dynamic-artifact-hosting-mode.md) (dynamic workloads in BoxLite microVMs). It does not approve customer exposure ([ADR 0007](0007-static-artifact-only-mode.md) still decides that).

## Context
An Astro SSR or Elysia app that keeps state needs a database. ManyForge Data (ADR 0009) is a browser-facing BaaS behind Row Level Security and is not a server-side connection string. Giving tenants SQLite on a volume would mean durable tenant disks, backups of tenant files and no isolation story. Giving them credentials to the platform PostgreSQL is acceptable only if (1) a tenant can reach nothing but its own database, (2) a tenant cannot starve the server or the other tenants, and (3) the tenant never learns anything that would let it be rotated out from under ManyForge: the platform's own credentials, the sealing keys, the admin role.

## Decision

### One database and one role per project and scope
Each project gets, on request, two databases: `mfp_<h>` for production and `mfp_<h>_pv` for preview (`<h>` is the project's uuid without dashes, as in `mfa_<h>`). Each is owned by a role of the same name, so there is nothing to join and the name is validated against one regex before it ever reaches SQL. Preview and production never share data: a preview of a migration cannot damage production, and a preview cannot read production rows.

The role is `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5`, with `statement_timeout=30s`, `idle_in_transaction_session_timeout=60s` and `temp_file_limit=64MB` set as defaults on it for its own database. The first two are ordinary settings a tenant may change for its own session; they are defaults against runaway queries, not limits. `temp_file_limit` is superuser-only, so the tenant cannot lift it. The hard bounds are the connection limit, the gate, the quota and `temp_file_limit`. The database is created from `template0` (UTF8), `REVOKE ALL ... FROM PUBLIC`, and the admin keeps `CONNECT`. `CREATE DATABASE ... OWNER` needs the platform admin to be able to `SET ROLE` to the owner for a moment; that grant is made for the statement and revoked straight after. The tenant owns its database (it can create schemas, tables, extensions the server allows, and run its own migrations at boot); it owns nothing else.

### The tenant never sees a password; it receives `DATABASE_URL`
The role password is 32 random bytes (base64url), stored only as a SCRAM-SHA-256 verifier in PostgreSQL and, for ManyForge's own use, sealed with the `mf-appdb-v1` key derived from `MANYFORGE_SECRETS_KEY` (AAD: project, scope, column, key version). It is never returned by the API, the SDK or an MCP tool, and it is not an environment variable an agent can read back: the supervisor builds `DATABASE_URL` in memory when it creates an instance and hands it to the workload, and log redaction covers both the whole URL and the bare password. `list_env` shows `managed: ["DATABASE_URL"]` so an agent knows the name exists without being able to set it (`env_name_managed`), and a project that already set `DATABASE_URL` itself cannot create a database until it unsets it (`env_name_conflict`). Rotating the password bumps a monotonic `secret_version`; the supervisor rolls production (`recycle`) and restarts the preview so no instance keeps the old one.

### Reaching the database: a gate, not the server
The tenant's microVM can reach exactly one address, the **gate**: an HAProxy container (TCP mode, no stats or admin port) on an internal network, that forwards to PostgreSQL on a second internal network. The gate is what gives the platform a hard ceiling:

- It caps the connections tenants hold at the same time (`maxconn 16` to PostgreSQL, `timeout queue 10s`; 48 accepted). One abusive tenant can queue and be refused; it cannot consume the server's connection slots.
- PostgreSQL's `pg_hba.conf` accepts tenant roles only from the gate's address, only into their own database (`sameuser`), and rejects everything else.
- PostgreSQL itself is not reachable from a tenant network and listens on its own internal network address.

ManyForge itself reaches PostgreSQL over a **unix socket** (a volume shared read-only with the ManyForge container). The socket is local: no TLS is required for it (the auth configuration treats a percent-encoded absolute-path host as local, and refuses `sslmode` other than `disable` with one). Tenant connections cross the gate over an internal bridge network with no other member, so they use `sslmode=disable`; the connection URL uses the gate's IP literal so no DNS is involved.

### The platform PostgreSQL is part of the deployment
Compose runs PostgreSQL 17 from a derived image (`deploy/postgres`, the official image pinned by digest), as user 999 with a read-only root filesystem, no capabilities, `no-new-privileges` and a small memory limit. The entrypoint starts it with an empty environment but four variables, generates a random superuser password on first initialisation that is never stored and is cleared at the end of init, initialises with the builtin C.UTF-8 locale provider, and creates `mf_admin` (`CREATEDB CREATEROLE`, not a superuser, not BYPASSRLS, no REPLICATION) with `CONNECT` on `postgres` only. `PUBLIC` loses `CONNECT` and `TEMPORARY` on `postgres` and `template1`, and the `postgres` role's password is set to NULL, so after init nobody can log in as a superuser over the network at all (local peer access only, from inside the container).

### Quotas
1 GiB per database and 10 GiB in total (owner-approved; a new 50 GB disk is planned). A watcher measures every 5 minutes. At 80% of its quota a database is flagged in `get_database` and in the runtime status. At 100% the role gets `NOLOGIN`, its backends are terminated, and the state is `suspended`; it resumes when an admin raises the quota. Creation is refused when the total would exceed 10 GiB or the data volume is under its free-space floor (`409 app_database_capacity`).

### The signed-in user reaches SSR apps in a header
A dynamic app that wants to know who is signed in does not parse cookies and does not call the auth service itself. The gateway resolves the session (Better Auth `getSession`, cached 15 s per token and bounded) and passes the result to the app as `x-manyforge-auth-state` (`authenticated`, `anonymous`, `unavailable` or `disabled`) and `x-manyforge-auth-user` (base64url JSON of id, email, name, verified flag, session id and expiry). The `__Host-mf_auth.*` cookies are no longer forwarded to the tenant, so a tenant can never replay or leak the session token of a visitor, and a client cannot spoof the headers (the gateway removes every incoming `x-manyforge-*` header). The app trusts them because only the gateway can reach it.

## Consequences and risks
- Tenant code can run any SQL inside its own database. Containment is PostgreSQL's own: no superuser, no cross-database access (`CONNECT` revoked from `PUBLIC`, `sameuser` in `pg_hba`), no `CREATEROLE`, bounded connections, statement time and temp files. Extensions that need superuser stay unavailable. A noisy tenant is bounded by the gate (16 backends for all tenants together), its own 5 connections and the quotas, not by CPU or memory accounting per tenant: that remains a single-node, shared-resource trade-off.
- **Rollback does not roll the schema back.** Production rolls back to an earlier release's artifact, not to the earlier database. Agents must write expand/contract migrations (add before use, remove only after no release uses it) and run them at boot. The agent guide says so.
- A tenant database is a durable thing. Nothing here ever drops a database or a role; deleting a project's database is deliberately not part of this change (no `DELETE` route).
- The platform admin password lives in the Compose environment of the host. Anyone who can read it can create and drop tenant databases; it is not given to the ManyForge process as a command-line argument or logged. Coolify injects every variable into every service, which is why the non-ManyForge names do not carry the `MANYFORGE_` prefix (the server rejects unknown `MANYFORGE_*` names).
- Auth stays optional. With `MF_PG_ADMIN_PASSWORD` empty the Compose file hands ManyForge an empty auth URL, which means unset everywhere, and static and dynamic hosting start as before; the PostgreSQL and gate containers may still run.
- Backups: the volume `manyforge-pg` is a new thing to back up and restore (issue #17 must cover it). Nothing in this change takes backups.

## Alternatives considered
- **Tenant connections straight to PostgreSQL.** Gives up the connection ceiling and makes `max_connections` the shared fate of every tenant.
- **PgBouncer as the gate.** Transaction pooling breaks session features tenants legitimately use (prepared statements, `SET`, advisory locks) and adds an auth layer to maintain. HAProxy only counts and queues connections.
- **One database with a schema per tenant.** `CONNECT`-level isolation, per-database settings and per-database sizing all disappear.
- **A shared password for all tenants, or one the agent chooses.** Defeats the point of rotation and of never showing a secret.
- **SQLite on a volume.** Durable tenant disks, no concurrency story across the rolling recycle, and nothing to constrain.
- **TLS between the gate and PostgreSQL.** Both are on a two-member internal network; the cost is certificate lifecycle for no additional party in the path.
