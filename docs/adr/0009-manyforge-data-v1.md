# ADR 0009 — ManyForge Data v1
Status: Accepted (owner decisions in the current conversation). Implements the Data half of ADR 0008. Implementation: Block 1 (per-project provisioning, see [docs/data.md](../data.md)) is done, and SQLite migration 0007 stores a per-project data hold (storage only; nothing enforces it yet). Block 2 pieces exist as library functions that no migration runner calls (process-local admission, ledger decision, session discipline, pinned post-check v1, ledger delta; see docs/data.md), and the per-project transaction lock is used only by the provisioner's two in-database stages: there is no migration runner. The query endpoint, the runner and the client are pending.

## Decision
- **Separate database per project:** `mfd_<h>`, distinct from the auth database `mfa_<h>`. Agent migration SQL can therefore never reach Better Auth's users, password hashes or sessions; Postgres has no cross-database access without `dblink`/`postgres_fdw`, which are unavailable.
- **Own query surface, no PostgREST:** one same-origin endpoint `POST /api/data/v1/query` accepting a strict JSON query (select/insert/update/delete, allowlisted identifiers, bounded AND filters, order, limit/offset). Values are always bind parameters; no raw SQL, functions or RPC from the browser. Keeps the single compiled executable.
- **Roles per project:** `_own` (platform, NOLOGIN), `_app` (migration owner of `public`, LOGIN, no CREATE on the database), `_anon` and `_user` (request roles), `_rt` (authenticator with only CONNECT, member of `_anon`/`_user` with SET and no INHERIT). All are NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS.
- **Row Level Security:** enabled and FORCED on every table, default deny. Each request runs `SET LOCAL ROLE` and transaction-local identity settings read by `auth.uid()` and `auth.role()` (SECURITY INVOKER helpers owned by `_own`).
- **Migrations:** applied by a connection that logs in as `_app` itself (never an admin session plus SET ROLE, because RESET ROLE would return to the admin), inside a wrapper function so the SQL cannot end the transaction. Privileges are the safety boundary; a catalog post-check (RLS forced everywhere, no SECURITY DEFINER, no materialized views, no TRUNCATE/REFERENCES/TRIGGER grants, no role settings, no extra schemas, size quota) rolls back violations. No SQL parser. History is append-only and checksummed in the project database. Dry runs and access checks run through the production query engine and roll back.

## Owner decisions
- Previews read and write the same data database as production, consistent with the shared user store.
- v1 scope excludes joins/embedding, OR filters, upsert, count, RPC and realtime.
- Rows reference users by id rather than foreign key: the conventional column is `user_id text not null default auth.uid()`, and owner policies compare it with `(select auth.uid())`. A platform-maintained mirror of user ids (enabling real foreign keys) is a later step.
- Agent migration SQL can list role and database names in the shared cluster, revealing other project ids but not their data. Accepted and documented for v1; catalog hardening is later work.
- Post-commit verification (owner decision, after audits found successive routes for tenant code to run at `COMMIT`, after the pre-commit checks): the pre-commit checks stay and close the known routes, but their completeness is not proven. After every migration commits, a fresh platform transaction repeats the post-check; any violation holds the project out of service before anything is served. A violating migration can therefore remain committed in that project's own database until an operator intervenes; isolation between projects is unchanged. The runner must implement this and the hold before migrations are exposed.

## Coordinator decisions (reversible)
- Data is opt-in per server (`MANYFORGE_DATA_ENABLED`, requires auth configuration) because it raises the PostgreSQL connection requirement.
- A failed migration returns the bounded, sanitized PostgreSQL message, SQLSTATE and position to the authenticated management caller only; the browser data API returns fixed codes.
- Disk use is limited by a periodic size check that refuses writes over quota; a hard limit needs per-tenant tablespaces later.
- Unique and foreign-key violations reveal row existence across RLS; this is documented for agents.
