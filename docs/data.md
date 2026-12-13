# ManyForge Data: provisioning, roles and the security model

Implements Block 1 of [ADR 0009](adr/0009-manyforge-data-v1.md) (package `@manyforge/data-service`): per-project PostgreSQL provisioning for ManyForge Data. **Only provisioning exists.** There is no query endpoint, no migration runner, no management API, SDK or MCP tool and no browser client yet (Block 2 and later). Nothing here is exposed to customers, and enabling it only creates databases and roles.

It reuses [ManyForge Auth's](auth.md) provisioning patterns on purpose: admin preflight, advisory lock with a bounded wait, intent row written first, compare-and-set status, `template0`, SCRAM verifiers, AES-GCM with per-column AAD, and refusal of dirty pre-existing state. Read [the auth document](auth.md) for the reasoning behind each; this page records what differs.

## Configuration

`MANYFORGE_DATA_ENABLED` is read by the server's `loadConfig`:

| Value | Meaning |
| --- | --- |
| unset or `0` | Data is off. No data provisioner is created and nothing changes from today. |
| `1` | Data is on. **Requires the auth configuration** (`MANYFORGE_AUTH_DATABASE_URL` and `MANYFORGE_AUTH_KEY`): startup fails without it, because data identity (the user ids that RLS policies compare) comes from auth. |
| anything else | A startup error. Messages name the variable, never its value. |

Unknown `MANYFORGE_DATA_*` names are rejected like every other unknown `MANYFORGE_*` name. There is no separate database URL or key: data uses the **same admin URL and the same `MANYFORGE_AUTH_KEY`** as auth, so one PostgreSQL server and one key to back up.

When on, startup creates the `DataProvisioner` and, after binding, runs `reconcile()` in the background. A failure is logged as a fixed code only (`manyforge-data: provisioning failed (<reason>)`). There are no routes yet.

### PostgreSQL connection requirement (operators: `max_connections`)

Data is opt-in because it raises the connection requirement. Startup reads `max_connections`, `superuser_reserved_connections` and `reserved_connections` from the server (as auth does) and **refuses to start** when the usable connections are fewer than the sum below; the error prints each number. An unreachable PostgreSQL is only a warning, as for auth.

| Part | Connections |
| --- | --- |
| ManyForge Auth, unchanged (24 instances x 3, admin pool 4, owner-role connections 4, headroom 5) | 85 |
| Data runtime pools: 24 pools x `_rt` limit 3 | 72 |
| Data provisioner admin connections (one lock session, one login to the project database; runs are serialised) | 2 |
| Data migration connections (`_app` limit 2) | 2 |
| Data operator headroom (on top of auth's) | 5 |
| **Usable connections required with Data on** | **166** |

"Usable" is `max_connections - superuser_reserved_connections - reserved_connections`, so the `max_connections` to configure is 166 plus the two reservations: **169 with PostgreSQL's defaults** (3 and 0). Without `MANYFORGE_DATA_ENABLED` the requirement stays 85 (88). The constants and the arithmetic are in `capacity.ts` and unit-tested; the 24-pool figure is the cap the Block 2 query service will use, the same as auth's.

## What provisioning creates

`DataProvisioner.ensureProvisioned(projectId)` derives every name from the canonical project id `prj_<uuid>` (`h` is its 32 hex digits) and from nothing else.

| Object | Name | Attributes |
| --- | --- | --- |
| Database | `mfd_<h>` | `TEMPLATE template0 ENCODING 'UTF8'`, owned by `_own`; created closed (`ALLOW_CONNECTIONS false`) and opened only after its ACLs are committed; distinct from the auth database `mfa_<h>` |
| Owner | `mfd_<h>_own` | `NOLOGIN`; owns the database and the `auth` and `manyforge` schemas; the admin has `SET` (no `INHERIT`) |
| Migration role | `mfd_<h>_app` | `LOGIN`, `CONNECTION LIMIT 2`; the admin has `SET` (no `INHERIT`) |
| Anonymous | `mfd_<h>_anon` | `NOLOGIN` |
| Signed-in | `mfd_<h>_user` | `NOLOGIN` |
| Authenticator | `mfd_<h>_rt` | `LOGIN`, `CONNECTION LIMIT 3` |

Every role is `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`. `_rt` and `_app` are each a member of `_anon` and `_user` with **`INHERIT FALSE, SET TRUE`**: they may `SET ROLE` to a request role but do not hold its privileges until they do. `ALTER ROLE _rt` and `_app` `IN DATABASE mfd_<h> SET search_path = public`. That is the only role setting anywhere: `_own`, `_anon` and `_user` carry none (a setting on a request role is removed, on `_own` it is refused; see Roles below).

The two login passwords are generated, stored encrypted in SQLite, and sent to PostgreSQL only as pre-computed `SCRAM-SHA-256` verifiers (4096 iterations), exactly as auth does.

**Database privileges.** `REVOKE ALL ON DATABASE FROM PUBLIC`, then `CONNECT` for `_rt`, `_app` and the admin only. Nobody but the owner has `CREATE` or `TEMP`, so `_app` cannot create schemas, extensions or temporary tables. The admin keeps `CONNECT` so it can repair the database.

**Inside the database** (platform SQL, run as `_own` through `SET LOCAL ROLE` on the admin's session, in one transaction that rolls back as a whole if any check fails):

- Schema `public`: `REVOKE ALL FROM PUBLIC`. It stays owned by `pg_database_owner` (that is, `_own`), and `_app` gets `USAGE, CREATE` on it with no grant option; `_anon` and `_user` get `USAGE`. This is the **second option** the task allowed. Making `_app` the owner is possible in PostgreSQL 17 (verified by experiment: it needs `_own` to be able to `SET ROLE` to `_app`, an extra membership), but an owner can `GRANT CREATE ON SCHEMA public` to anyone, including the request roles, which `_app` must not be able to do.
- Schema `auth` (owned by `_own`): `auth.uid()` and `auth.role()` return `text`, `NULLIF(current_setting('manyforge.uid' / 'manyforge.role', true), '')`, `LANGUAGE sql STABLE SECURITY INVOKER`. `EXECUTE` is revoked from `PUBLIC` and granted to `_anon`, `_user` and `_app`; so is `USAGE` on the schema. The brief's literal `pg_catalog.nullif(...)` does not exist in PostgreSQL (`NULLIF` is syntax, not a function), so the unqualified `NULLIF` is used; it cannot be shadowed, so the effect is the same.
- Schema `manyforge` (owned by `_own`): the ledger `manyforge.migrations(id text primary key, checksum bytea not null, applied_at timestamptz not null default now(), seq bigint generated always as identity)` with RLS **enabled and forced**; `_app` has `SELECT` and `INSERT` only, and two policies (`migrations_app_select`, `migrations_app_insert`) admit exactly those. `manyforge.apply(sql text)` is `plpgsql SECURITY INVOKER`, body `EXECUTE sql`, executable by `_app` only. Block 2 applies migrations through it.
- Default privileges, run by the admin as `SET LOCAL ROLE _app`: for what `_app` creates in `public`, `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences to `_anon` and `_user`. `TRUNCATE`, `REFERENCES` and `TRIGGER` are never granted. The statements first reset the request roles' defaults, so a pre-existing entry cannot keep a privilege we never grant.

## Dependency on auth

`ensureProvisioned` first requires the project's `project_auth` row to be **enabled and `ready`**, and otherwise answers the fixed code `auth_not_ready`, changing nothing: no row, no role, no database, and nothing recorded as a failure. The same check runs again under the lock, and `reconcile()` reports `auth_not_ready` for a data row whose auth was later disabled, without re-driving it or marking it failed.

The credential getters (`getRuntimeConnectionString`, `getAppConnectionString`) depend on the **data row only**, as specified: enabled and `ready`. They do not consult auth, so a project whose auth is disabled afterwards keeps working connection strings until Block 2 decides otherwise.

## The flow

The flow is the auth provisioner's: derive names, check the admin role, write the intent row (names and both sealed passwords) first, then under the maintenance-database advisory lock (see [Locks, contention budget and the two stages](#locks-contention-budget-and-the-two-stages)) re-read the row and converge every step: roles, database, database grants, platform SQL, default privileges, role settings. Status writes are compare-and-set (`provisioning` -> `ready` or `failed`, `failed` -> `provisioning`, `ready` -> `ready` for an upgrade); a failed upgrade of a `ready` row leaves it ready and usable. **Nothing is ever dropped**: not a database, role, schema, function or table, and disabling sets `enabled = 0` and drops nothing. `reconcile()` re-drives enabled rows that are `provisioning`, `failed` or provisioned by an older `DATA_SCHEMA_VERSION`. A ready row whose credentials went stale is handled by `recoverCredentials` (below), not by `reconcile()`.

### Locks, contention budget and the two stages

Two advisory locks serialise work on a project. When a lock is not acquired, the stage or run returns the fixed code `lock_timeout`, which is **never recorded** on the row, because it says nothing about the project. Neither lock uses PostgreSQL's `lock_timeout` setting.

- **Maintenance-database lock** (`manyforge-data:<projectId>`, `pg_try_advisory_lock` on the provisioner's lock session, polled every 100 ms). Taken once per run, before the row is re-read. Its wait is the **contention budget** `lockWaitMs` (default 60 s; zero is one immediate try), spent once per run. Source: `DataProvisioner` in `provisioner.ts`.
- **Project transaction lock** (`project-lock.ts`: `pg_try_advisory_xact_lock` on the project database `mfd_<h>`, two-`int4` key form, so it cannot collide with the lock above). The provisioner takes it in its two in-database transactions, `schema_failed` (platform SQL) and `grants_failed` (default privileges), with **one immediate try** (`waitMs: 0`). A held lock fails that stage with `lock_timeout` and its transaction rolls back. The helper can poll for up to 120 s when asked, but the provisioner does not ask for that; polling is an optional helper feature, not a provisioner behaviour. Nothing else on a project database is under this lock: roles, database ACLs, `ALLOW_CONNECTIONS` and role settings run outside it.

**Assumptions the project lock makes.**
- Each in-database transaction is `BEGIN ISOLATION LEVEL READ COMMITTED`, with the lock as its first statement. The helper checks the level and answers `project_lock_failed`, taking no lock, at any other level.
- The connection is **fresh**: one trusted connection to `mfd_<h>` is opened for the in-database block (both stages), used, and closed. The helper's read-back cannot tell a transaction lock from a session lock on the same key, so the connection must carry none. The provisioner takes no session lock on the project database; its only session lock is on the lock session in the maintenance database, a different database.

**The two stages are not one transaction.** `schema_failed` commits the platform schema, ledger policies and checks before `grants_failed` starts. If `grants_failed` then finds the project lock held (`lock_timeout`), the first commit **stays**: the database has the new platform schema but the earlier default privileges. The project's `schema_version` is unchanged, because it is written only by `markReady` after every stage succeeds. A ready row stays ready and usable at its prior version. The next run re-drives every step from the stored row; the steps are convergent, so that run finishes the upgrade.

**Latency and the network are not bounded by the budget.** The contention budget and the poll interval bound only waits for another holder. A query or connection that stalls is not bounded by them. The project-database client has a 10 s connection timeout and a 120 s `statement_timeout`; nothing else in this document sets an end-to-end deadline on a run.

**Admission (process-local).** `MigrationAdmission` (`migration-admission.ts`) allows at most one active migration per project and at most `DATA_MIGRATION_CONNECTIONS` across projects in **one process**. A request over either bound is refused at once (`migration_project_busy` or `migration_capacity_busy`), never queued. It cannot see other ManyForge processes, and nothing calls it yet: no migration runner exists and the provisioner does not use it.

**Not yet in place.** There is no migration runner, so nothing takes the project transaction lock on behalf of a migration. A migration is therefore not serialised against provisioning or against another migration on the same database, and the admission budget is not enforced across processes. The tests cover the lock, the provisioner's two stages and the admission in isolation, not an end-to-end migration.

### Result codes

Every result is a fixed code; nothing from PostgreSQL, a path or a credential is ever in one. They are **returned** by `ensureProvisioned`, `reconcile()` (per project) and `recoverCredentials`; only some are **recorded** on the row.

| Code | Returned when | Recorded on the row |
| --- | --- | --- |
| `invalid_project_id` | the id is not the canonical `prj_<uuid>` | no (no row) |
| `project_not_found` | the control plane has no such project, or (for `recoverCredentials`) no data row | no |
| `data_disabled` | the data row is disabled | no |
| `auth_not_ready` | the project's auth is not enabled and `ready`; checked on entry, again immediately before the intent row is written (after the run has waited its turn), and again under the lock | no |
| `recovery_throttled` | `recoverCredentials` was called again before its cooldown elapsed | no |
| `admin_role_unsafe` | the admin role or its environment failed the preflight (see below) | no (nothing was changed) |
| `postgres_unsupported` | PostgreSQL older than 16 | no |
| `provisioning_failed` with a `reason` | a stage failed; `reason` is one of the codes below | the reason is recorded only when the row is `provisioning` (it then becomes `failed`); a `ready` row is never flipped |

Failure reasons: `postgres_unreachable` (also returned, unrecorded, when the very first connection fails before any row exists), `lock_timeout` (returned, **never recorded**: the maintenance lock was not acquired within `lockWaitMs`, or a stage found the project lock held on its single try; either says nothing about the project; see [Locks, contention budget and the two stages](#locks-contention-budget-and-the-two-stages)), `secrets_unreadable`, `roles_failed`, `database_failed`, `database_grants_failed`, `schema_failed`, `grants_failed`, `preexisting_state_unsafe`, `finalize_failed`. `onFailure` receives the reason and, when there is one, the SQLSTATE or Node error code, never a message.

### Trusted sessions

Every privileged connection (the admin pool, the project-database session, and in ManyForge Auth the owner-role sessions and the Better Auth migration pool) is made through `trusted-connection.ts` and nothing else; a unit test fails if either provisioner constructs a client directly or builds a pool without it.

- **Search path.** The session is created with `-c search_path=pg_catalog,pg_temp` appended **after** whatever `options` the URL carries (PostgreSQL applies startup options in order, and a startup option outranks role and database defaults; `PGOPTIONS` in the environment is not consulted once the URL names `options`). The first statement of every session is `set_config('search_path', 'pg_catalog, pg_temp', false)` followed by a read-back, and a session that does not report exactly that is destroyed, never used. `pg_temp` is last so a temporary relation cannot shadow a catalog one; `public`, the role's and the database's defaults are never in the path. Better Auth's migrations name their schema explicitly (`schemaName: "auth"`), so they do not depend on the path, and the auth migration tests pass unchanged.
- **Qualified lookups.** Catalog relations and functions in the provisioners' SQL are written `pg_catalog.<name>`, comparisons between catalog `name` values and parameters are on explicitly typed text (`::pg_catalog.text`, `::pg_catalog.regclass`), and advisory locks use explicit types (`pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8)`). `NULLIF` and `COALESCE` are syntax, not functions, so they cannot be qualified (or shadowed). Operators resolve through the pinned path.
- **`createrole_self_grant`.** PostgreSQL 16 can give a role's creator `INHERIT` and/or `SET` on every role it creates, from a setting an operator may have put on the admin's login. The admin session overrides it to empty and verifies the effective value, so the creator keeps only `ADMIN OPTION`. (Verified: left alone, `createrole_self_grant = 'inherit,set'` does give the admin `INHERIT` and `SET` on a role it creates.)
- **Maintenance database.** The preflight also refuses (`admin_role_unsafe`) when `CREATE` on the maintenance database's `public` schema is held by `PUBLIC` or by any role other than the schema's owner and the admin itself. This is not a precondition of the pinned sessions; it keeps the operator's own tooling honest.

### Roles: provenance, repair and what is never adopted

Every role ManyForge creates is created together with a **provenance marker** in one transaction: the role's comment is `manyforge-data:v1:<projectId>:<role name>`. Only an admin with `ADMIN OPTION` on a role can set or change its comment, and `_app` cannot. A role is *known managed* only if its comment is exactly that string for this project and this role name.

- **A role without the marker is never adopted**, whether or not it looks clean: it is refused with `preexisting_state_unsafe` before anything is set on it (in particular its password is not touched). Nothing here repairs a role of unknown provenance.
What is repaired or refused on a role that is known managed (provenance and memberships are validated first; the order is: provenance, expiry and `_own`'s settings, memberships, then repair):

| Role | Role-level and per-database settings | Finite expiry | Login flag, connection limit, `SUPERUSER`/`REPLICATION`/`BYPASSRLS` |
| --- | --- | --- | --- |
| `_own` | **refused** (any setting, global or per database; the owner of everything in the database fails closed) | refused | `NOLOGIN`; refused if it differs and the admin cannot change it |
| `_anon`, `_user` | **repaired**: every setting is removed, global and per database, including `search_path = public` in this database (that is the login roles' value and has no place on a request role) | refused | `NOLOGIN`, no connection limit; other attributes as above |
| `_app`, `_rt` | **repaired**: everything except `search_path = public` in this database is removed; the stored password is re-applied on every run | repaired (reset to no expiry) | `LOGIN` with their limits (2 and 3) |

A repair is `ALTER ROLE ... RESET ALL` (global) or `ALTER ROLE ... IN DATABASE <db> RESET ALL`, and touches only these four roles. A setting on a request role is inert (role settings apply at login, and these roles never log in), which is why repairing it is safe and why it is not worth refusing a project over; `_own` is refused instead because nothing about it is inert. The expiry, `NOLOGIN` and security-attribute requirements are unchanged: nothing about them is repaired on a `NOLOGIN` role, and a role that fails them fails the run. A role without the marker is never repaired, whatever it carries.

**Known limitation (low, not blocking Block 1).** The repair runs `RESET ALL` and does not reread the catalogs afterwards, so a setting that `RESET ALL` does not clear (an operator-set one that PostgreSQL treats as privileged) would not be caught by the run itself. Such a setting is not expected from the `_app`/`_rt`/`_anon`/`_user` roles, which have no privilege to set one, but a DBA who suspects one on a managed role should check `pg_db_role_setting` by hand.
- **Memberships are never repaired**, only refused: a managed role that is a member of anything, a managed role granted to anything outside the expected pairs, any `ADMIN OPTION` on a managed role held by anyone but the admin, any membership of a managed role with `INHERIT` (the admin's own included), and `SET` held by the admin on anything but `_own` and `_app`. Rows granted by another grantor are reported, not fixed (the admin only manages the grants it made itself). Attributes (`SUPERUSER`, `REPLICATION`, `BYPASSRLS`, a login flag, a connection limit) that the admin cannot or may not change fail the run.

### The database is closed until its ACLs are committed

`CREATE DATABASE` uses `ALLOW_CONNECTIONS false`, so a database whose default ACL would let `PUBLIC` connect is never reachable. Before the project's first successful run the provisioner also closes a database it finds already existing and open. `REVOKE ALL FROM PUBLIC`, the `CONNECT` grants and the check that nothing else is in the ACL are one transaction; only after it commits is `ALLOW_CONNECTIONS true` set. A crash (or a refusal) anywhere in between leaves the database **closed** (PostgreSQL then answers `55000`), and the next run, finding the row still not `ready`, closes it again before touching the ACLs. An upgrade run on a `ready` project never closes its database. Schema `public` must still belong to `pg_database_owner`; otherwise the run is refused before any platform SQL runs.

### Recovering stale managed credentials on a `ready` row

`reconcile()` skips rows that are `ready` at the current layout version, so it never notices that a managed role's password was changed or its settings altered outside ManyForge. `DataProvisioner.recoverCredentials(projectId)` is the bounded repair for that, meant to be called by Block 2's pool when a login is refused with `28P01`:

- It re-drives the project (provenance and memberships verified first, stored passwords re-applied, settings of `_app`, `_rt`, `_anon` and `_user` repaired, every convergence step re-run) and then **logs in as both `_app` and `_rt` with the stored passwords** to confirm. It never generates a new password, never adopts a role of unknown provenance, and never touches data.
- **Bounded:** at most one run per project per `recoveryCooldownMs` (default 60 s; a call inside the cooldown answers `recovery_throttled` without touching PostgreSQL, and a failed run counts), runs are serialised with every other run of the provisioner, the lock wait is bounded as usual, and at most 1 024 projects' last recovery times are remembered (oldest forgotten first).
- A failure leaves the row `ready`. If the stored secrets cannot be opened (the master key was lost or changed) it answers `secrets_unreadable`: that is not recoverable here (see Key management). A row that is not `ready` is simply provisioned.

Differences from auth worth knowing:

- Runs are **serialised within a process**, so the provisioner holds at most two admin connections (the lock session and one login to the project database). All in-database work is the admin session doing `SET LOCAL ROLE`; there is no bare `_own` or `_app` login during provisioning.
- The admin preflight is the **same code** (`checkAdminRole`, in `admin-preflight.ts`, shared with auth): a superuser, a `BYPASSRLS` role, a role without `CREATEDB` or `CREATEROLE`, a member (directly or indirectly) of a superuser or `BYPASSRLS` role or of `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`, one connected through `SET ROLE`, or one whose maintenance database's `public` schema is creatable by others, is refused with `admin_role_unsafe` and nothing is changed.
- Dirty pre-existing state is refused with `preexisting_state_unsafe` (the role rules above, plus, for objects: a third party in the ACL of the database, `public`, `auth`, `manyforge`, the ledger or the three functions; an object owned by someone other than `_own`; `public` owned by anyone but `pg_database_owner`; an extra policy on the ledger; a default privilege of `_own` or `_app` that names a stranger or grants more than DML). Over-grants to the roles we manage (for example `CREATE` on the database to `_app`) are converged back rather than refused. The platform SQL runs in one transaction, so a refusal leaves no half-built schema behind.

## Security model (what this block provides, and what it does not)

What the provisioned database guarantees, each checked against the catalogs and by logging in (see [Tests](#tests)):

- Agent SQL runs as `_app` (Block 2 will connect as it; `RESET ROLE` returns to `_app`, never to an admin). `_app` cannot create schemas, extensions, roles, databases or temporary tables, cannot create objects in `auth` or `manyforge`, cannot `SET ROLE` to `_own`, cannot alter the ledger or its RLS, cannot grant `public` onward, and has only two connections.
- **The ledger is append-only for `_app`, and that is all it is.** `UPDATE`, `DELETE` and `TRUNCATE` are denied by privilege, and no policy allows them either, so an entry, once written, cannot be changed or removed by `_app`. It does **not** prove who wrote an entry or that the entry describes what ran: `_app` can `INSERT` any row it likes (any `id`, any `checksum`), and `manyforge.apply` runs arbitrary SQL as `_app`, so SQL submitted as a migration can write a ledger row that names a different migration, or none, and a migration can run without leaving one. The ledger is the record of what `_app` *claims*, never evidence of what was applied. Authenticity comes from the gate described under "Requirements for Block 2".
- A bare `_rt` connection holds no privilege on any table, sequence, function or schema. A request opts in with `SET LOCAL ROLE _anon` / `_user` and sets `manyforge.uid` / `manyforge.role` with `set_config(..., true)` (transaction-local) inside the same transaction. That is the **only** supported way: see the next point and "Requirements for Block 2" for what keeps the identity from outliving the request.
- Transaction-local settings and roles are cleared by the end of the transaction, not by anything else. A value set with `set_config(..., false)`, a `SET ROLE` or `SET` without `LOCAL`, or any session-level state is **not** cleared at the end of the transaction and would be inherited by whichever request next uses the connection. Nothing in this block prevents that: it is the pool's job (below), not a property of the roles.
- PostgreSQL lets a role change **its own** password and role-level settings, so agent SQL running as `_app` can do `ALTER ROLE _app PASSWORD ...` or `ALTER ROLE _app SET ...` (it cannot touch `_rt`, any other role, or a role's provenance comment: tested). The effect is a stale stored credential or a foreign setting on `_app` that persists across connections. `recoverCredentials` re-applies the stored password and repairs the settings on `_app` (every setting except `search_path = public` in this database), and the same repair covers `_rt`, `_anon` and `_user`; `_own` is refused rather than repaired (see Roles). The Block 2 delta check must still reject a migration that changes a role's password or settings (requirement 1).
- `_rt` and `_app` cannot connect to the project's auth database, to another project's data database, or with another project's role name.
- `manyforge.apply` cannot end the surrounding transaction (`COMMIT`, `ROLLBACK`, `END`, `ABORT` are refused with `0A000`, on PostgreSQL 16 and 17), and runs with the caller's privileges (`SECURITY INVOKER`).

Not provided here, and still required before any customer exposure: the query engine and its identifier allowlist, the migration runner and its catalog post-check, quotas (rows, bytes, requests), the periodic size check, per-request limits, and the exposure approval under ADR 0007. Two properties of PostgreSQL to design around:

- `manyforge.uid` and `manyforge.role` are ordinary custom settings that **any** role may set with `set_config`. They are trustworthy only because the browser never sends SQL: the Block 2 engine builds every statement from a validated query and sets them itself. Raw SQL from a browser, in any form, would let a user claim any identity.
- The role and database names in a shared cluster are listable by agent SQL (ADR 0009 accepts this for v1). Other projects' ids can be learned from them, not their data.

### Migration ledger read helper (`migration-ledger.ts`)

`decideMigrationFromLedger(client, projectId, candidate)` is a **read-only helper** for the future runner. It executes no tenant SQL, writes nothing and changes no setting. Nothing calls it yet: there is no migration runner, route, SDK or MCP surface.

**Statements.** On success it sends **three** fixed, parameterised `SELECT`s, in this order, on the caller's connection:

1. **Search-path probe.** `SELECT pg_catalog.current_setting('search_path')::pg_catalog.text`. It has no operator, no comparison and no unqualified name, so it means the same under any path. Only if the answer is exactly `pg_catalog, pg_temp` are the later statements sent, because they use operators that resolve through the path.
2. **Preconditions.** The transaction isolation is `read committed`; the database is the project's `mfd_<h>`; `current_user = session_user = mfd_<h>_app`; this backend holds the project's advisory lock (checked in `pg_locks`); and the ledger's RLS admits `_app` through a permissive `true` policy with no restrictive policy.
3. **Ledger read.** One `SELECT ... LIMIT 10001` with no `ORDER BY`. Any failed or mismatched check above returns `ledger_precondition_failed` before this statement is sent, and the ledger is not read.

The helper takes a **snapshot** of the candidate's id and checksum once, before the first query, and works on a private copy, so later changes by the caller do not affect the decision.

**Caller's obligations (not all can be proven from here).** The connection is fresh, carries no session advisory lock and no unverified state; the transaction is a fresh top-level `BEGIN ISOLATION LEVEL READ COMMITTED` with no savepoint open; and the caller took the project lock with `acquireProjectTransactionLock` in that transaction.

**Limits of the checks.**
- `pg_locks` does not say whether an advisory lock is a transaction lock or a session lock, nor whether a transaction block is top-level. A session lock on the same key, or a call outside a transaction block, would satisfy the lock check. Freshness and top-level status are the caller's responsibility.
- Statements 2 and 3 are separate. Every privileged writer of the ledger's policies and of `_app`'s privileges (the provisioner's in-database stages and any operator with the owner role) must take the same project lock. A writer that ignores it can change them in between, and nothing here detects that.
- `READ COMMITTED` means each statement sees what was committed before it began, so the decision is only as current as its read. The delta gate (requirement 1) re-checks at commit time.

**Outcomes.** Decided in this order:

| Result | Meaning |
| --- | --- |
| `ledger_too_large` or `ledger_invalid` | refused **even when the candidate's id is already recorded**: validity and size take precedence over the retry rule |
| `ok: true`, `already_applied` | the same id is recorded with the same 32-byte checksum (compared in constant time) |
| `migration_conflict` | the same id is recorded with a different checksum |
| `migration_out_of_order` | the id is absent and sorts before the newest recorded id (plain code-unit order of the canonical id) |
| `ledger_full` | the ledger holds `MAX_LEDGER_HISTORY` (10 000) rows and would take another; only for `apply` |
| `ok: true`, `apply` | otherwise |
| `ledger_precondition_failed` | a precondition above failed |
| `ledger_read_failed` | a query call failed; `errorCode` is the SQLSTATE or Node code, never a message |

The `ok: true` result also reports `ledgerSize`.

**History validity (`ledger_invalid`).** Each row must have a canonical id, a 32-byte checksum, and a `seq` that is a canonical positive int8 decimal (no sign, no leading zero, no whitespace, at most 2^63 − 1). A repeated id, a repeated `seq`, or ids that do not increase along `seq` also invalidate the history. Rows are ordered by `seq` numerically, not by insertion or by the order the database returned them. Gaps in `seq` are allowed and carry no meaning.

**Bounds: rows returned, not server cost.** The helper accepts at most 10 000 rows and reads 10 001 to detect an oversize ledger. Values are cut to at most 79 id bytes and a 32-byte checksum before they leave the server, so the rows this process receives and processes are bounded. The `LIMIT` does not bound the server's work: heap reads, detoasting, elapsed time and I/O are limited only by the connection's own `statement_timeout`, which this code does not set.

**What a pass establishes.** A history that passes is only well-formed. `_app` can insert any row with any id, checksum and `seq`, so the helper cannot tell who wrote a row, in what order it was inserted, or that it describes something that ran. The transactional delta gate (requirement 1) is still required and is not replaced by this helper.

**Not provided.** No runner, no external contract, no authorship validation, no cross-process admission.

Requirements 1–6 below are unchanged by this helper. None is marked met.

## Requirements for Block 2 (recorded here; Block 2 components are in progress, and no runner exists yet)

These are gates, not suggestions. A Block 2 change that does not meet them does not ship.

1. **Transaction delta verification is mandatory.** Because `manyforge.apply` runs arbitrary SQL as `_app` and the ledger is only what `_app` says, a migration must be applied in **one transaction that the platform, not the SQL, ends**, and before committing, the platform itself must read the transaction's effect and compare it with what it expects: the exact set of ledger rows added (exactly one, with the `id` and the `checksum` of the submitted migration, written by the platform's own statement and not by the SQL), and the catalog delta (objects created, altered or dropped; RLS enabled and forced on every table; no `SECURITY DEFINER`, no materialized view, no `TRUNCATE`/`REFERENCES`/`TRIGGER` grant, no role or database setting and no change to any role, its password or its attributes, no extra schema; size within quota). A violation rolls the transaction back. This delta, not the ledger, is what makes a recorded migration trustworthy.
2. **Global migration concurrency.** At most one migration runs per project at a time across **all** ManyForge processes (a PostgreSQL advisory lock taken on the project database, with a bounded wait), and the number of migrations running across all projects at once is bounded, so that `_app`'s two connections per project and the connection budget in this document hold. The in-process serialisation of the provisioner does not provide this.
   *Status: partly in place. The per-project transaction lock (`project-lock.ts`) exists, and the provisioner's two in-database stages take it with one immediate try. The process-local admission (`migration-admission.ts`) exists. No migration runner uses either, the admission is per process, and the cross-process budget is not implemented.*
3. **Safe pooled state.** A connection is returned to a pool, or reused, only after the platform has verified it is clean: no open transaction, `current_user = session_user`, `manyforge.uid` and `manyforge.role` unset, no session-level settings, no temporary objects, no prepared statements or advisory locks the platform did not take (`DISCARD ALL` or an equivalent reset, **then a check**); a connection that fails any of this, or whose state is in doubt, is destroyed. A request's identity is set only with `set_config(..., true)` and `SET LOCAL ROLE` inside a transaction the platform ends. Pools of `_rt` connections are per project and bounded by the role's limit of 3.
4. A refused `_rt` or `_app` login (`28P01`) is handed to `recoverCredentials`, which is already bounded; the pool must not retry login in a loop. **Recovery needs connection slots of its own**: it logs in as both `_app` (limit 2) and `_rt` (limit 3) to verify, and re-drives through the provisioner's two admin connections. The Block 2 pool must therefore keep at least one `_rt` and one `_app` slot free per project (or close the project's pool first) while a recovery runs, or the verification login can fail with `53300` for lack of a slot and be reported as `roles_failed`; the connection budget above does not count them separately.
5. **Pinned migration post-check and session discipline.** *Status: a Block 2 requirement, not implemented; nothing in Block 1 runs a migration.*
   - **Version match.** The catalog post-check of requirement 1 is part of the migration transaction and must be pinned to the layout version the project was provisioned at (`schema_version`): it compares against the exact expected catalog of that version, so a layout upgrade and a post-check change land together and a migration is never judged by a rule newer or older than the database it runs on. It must read through the same trusted, qualified lookups as the provisioner (see Trusted sessions).
   - **Session discipline.** In the migration transaction, after the tenant SQL and **before any platform work, including the ledger insert**, the platform runs on a true unprivileged `_app` login (never an admin session): `RESET ROLE`; `SET LOCAL search_path = pg_catalog, pg_temp`; and verifies `current_user = session_user = ` the expected `_app` role, the effective search path, that catalog references are trusted and qualified, and that types are explicit. Any failure rolls the transaction back.
6. **An unsafe re-drive must be handled before serving.** When `reconcile()` or `recoverCredentials` reports `preexisting_state_unsafe` (or `admin_role_unsafe`) for a project, its row is still `ready` and its getters still return working connection strings, so the state the provisioner refused to touch is still being served. Block 2 must decide this explicitly before it serves a project: a project whose last re-drive was refused is held out of service (or served read-only under a documented policy), not served as if nothing happened. The provisioner does not do this for it, because it never flips a ready row on a failed upgrade. *Status: the storage for a hold exists (`hold_reason`, `setHold`, `clearHold`, migration 0007, see Control-plane state). Nothing sets it automatically and nothing enforces it, so this requirement is still open.*

## PostgreSQL operator notes

- The same notes as [auth](auth.md#postgresql-operator-notes) apply: `PUBLIC` keeps `CONNECT` on `postgres` and `template1`, the admin gets `SET` on the roles it creates, and PostgreSQL 16 or newer is required.
- **Data volume.** Each project's database lives in the cluster's default tablespace; disk use is not limited yet (a periodic size check comes in Block 2, hard limits would need per-tenant tablespaces).
- **Checkpoints.** `CREATE DATABASE` and especially `DROP DATABASE` force checkpoints, which are slow on a busy cluster. ManyForge never drops; an operator who removes a project's data does so by hand.
- **Backup.** The data databases are as valuable as the auth databases: they need the platform PostgreSQL's own backup, restore and upgrade policy (issue #17), including the roles (`pg_dumpall --roles-only` or equivalent), because the databases are useless without `mfd_<h>_*`.

## Key management

The two login passwords are sealed with the same master key and data key as auth (`MANYFORGE_AUTH_KEY`, `HKDF-SHA256`, info `mf-auth-v1`, AES-256-GCM) under their own AAD labels, `project_data.app_password_enc` and `project_data.rt_password_enc`, so a ciphertext cannot be moved between the two columns, between projects, or into an auth column. The stored form is the `mfe1.<key_version>.<base64url>` envelope.

**Back `MANYFORGE_AUTH_KEY` up separately from the SQLite database and from the PostgreSQL backups.** Without it the encrypted `_app` and `_rt` passwords cannot be recovered: the databases and their data survive, but ManyForge can no longer connect, and the roles can only be re-keyed by re-provisioning with new passwords. Keeping the key next to a backup defeats the encryption. Rotation is not implemented (only key version 1 exists); do not change the key of a running installation. Losing the key now costs both auth and data.

## Control-plane state

SQLite migration `0006_project_data` (appended; 0000-0005 are untouched) adds `project_data`, accessed through `ProjectDataStore`: `project_id` (primary key, foreign key to `projects`), `enabled`, `state` (`provisioning`, `ready`, `failed`), `failure_reason`, `db_name`, the five role names, `app_password_enc`, `rt_password_enc`, `key_version`, `schema_version`, `config_version`, `created_at`, `updated_at`. `CHECK` constraints enforce that every name derives from the canonical project id, that both password columns hold an `mfe1.` envelope, and that `failed` and `failure_reason` go together. Triggers forbid deleting or replacing a row, changing its identity, or decreasing a version counter; the store additionally keeps `updated_at` from moving backwards.

SQLite migration `0007_project_data_hold` (appended; 0000-0006 keep their checksums) adds one nullable column, `hold_reason`, with a `CHECK` that admits only `preexisting_state_unsafe` and `admin_role_unsafe` (`PROJECT_DATA_HOLD_REASONS`). Existing rows get `NULL` (not held); the three `project_data` triggers are unchanged. `ProjectDataStore` exposes two compare-and-set writes, both of which bump `config_version` only when they apply:

- `setHold(projectId, reason, expectedConfigVersion)` applies only while no hold exists and the row still has the `config_version` the caller observed. An existing hold is never replaced by another reason.
- `clearHold(projectId, expectedReason, expectedConfigVersion)` applies only when both the reason and the version match, so a stale writer cannot lift a hold that was cleared and set again.

The hold touches nothing else (not `state`, `enabled`, the names or the secrets), and the lifecycle writes (`markProvisioning`, `markReady`, `markFailed`, `setEnabled`) leave it alone. **Only the storage layer exists.** Nothing reads `hold_reason` yet: `ensureProvisioned`, `reconcile()`, `recoverCredentials` and the credential getters ignore it, and no route, SDK or MCP tool sets it. Holding a project out of service is Block 2's decision (requirement 6 below).

### Backup before upgrade, and downgrade

An installed build that runs `0007` cannot be downgraded in place: the previous build's migration list refuses a database that contains an unknown migration, so it will not open the file. The only supported way back is to restore a backup taken before the upgrade.

- **Take the backup as one consistent SQLite copy** (for example `VACUUM INTO` from a connection, or the SQLite online backup API), with the server stopped or the copy made through SQLite. Do not copy the live `control-plane.sqlite` alone while it is in WAL mode: the `-wal` file holds committed pages, so the main file alone can be incomplete or inconsistent.
- **Restore a single-file SQLite backup** with the server stopped and all database connections closed. Preserve the current database and any `-wal` and `-shm` files together in a separate location. Restore the backup into a clean location; never pair it with sidecar files from the upgraded database. Keep the server offline until the restored metadata has been checked against PostgreSQL.
- **What a restore loses.** Every SQLite write made after the backup is gone: project rows, auth and data state, the hold, release and deployment records and their audit entries. The PostgreSQL servers are not touched, so the `mfa_<h>` and `mfd_<h>` databases and their roles keep whatever happened after the backup. The restored control plane may therefore disagree with PostgreSQL (for example a database or role that exists in PostgreSQL but has no row, or a row whose stored password no longer matches the role). Reconcile the two before reopening, and do not assume the restored file describes the live cluster.
- The backup procedure above has been exercised only on disposable files (`packages/storage/src/project-data-hold.test.ts`: a `VACUUM INTO` copy at 0006, the upgrade of the live file, the restore, the previous build's open, and the re-upgrade). That shows the file-level mechanism works. It is **not** a tested production recovery: restore on a clean host, the PostgreSQL side and the reconciliation step are still owed under issue #17 and the backup policy in [distribution.md](distribution.md).

## Tests

- `bun run test` includes the unit tests: names, the configuration, the capacity arithmetic, the trusted connection string and the source guard on privileged connections (`packages/auth-service/src/trusted-connection.test.ts`), the SQL text (no `DROP`, no `TRUNCATE`/`REFERENCES`/`TRIGGER`, no `SECURITY DEFINER`), the server's `MANYFORGE_DATA_ENABLED` rules, and the `project_data` store and migration constraints.
- `bun run test:pg` also runs `packages/data-service/src/pg/provisioner.pgtest.ts` against the disposable PostgreSQL container ([auth, Tests](auth.md#tests)), on PostgreSQL 16 (the minimum) and 17. `bun run test:pg data-service` runs only the files whose path contains `data-service` (any number of such substrings may be given). It covers: provisioning, idempotency and concurrency within and across instances; the dependency on auth (no row, provisioning, failed, disabled, disabled later); the admin preflight (superuser, `BYPASSRLS`, missing `CREATEROLE`, membership of `postgres` directly or through a group, host-file roles, `SET ROLE`); dirty roles, memberships, settings and ACLs for each of the five roles and each object, including that a failed run changed nothing and that a failed upgrade leaves a ready project ready; every role attribute, membership, database/schema/function/table ACL and default privilege read back from the catalogs; `_rt` having no privilege of its own; logging in with the stored passwords; cross-database isolation (`mfa_<h>`, another project's `mfd_`); what `_app` cannot create; `_app` creating a table that `_anon` and `_user` reach through default privileges, with a full RLS round trip through a bare `_rt` connection; `auth.uid()`/`auth.role()` semantics; the append-only ledger; `manyforge.apply`; connection limits; reconcile after a crash at each stage; bounded lock waits; and that disabled projects drop nothing.
- Locks and admission: `project-lock.test.ts` covers key derivation, isolation checks, acquisition and read-back. `pg/project-lock.pgtest.ts` uses separate sessions to verify visibility after commit, release after rollback or disconnect, and progress for another project during contention. It also verifies partial-upgrade recovery: if the grants stage is busy after the schema stage commits, the ready row keeps its old version; a subsequent run after release finishes the upgrade. `migration-admission.test.ts` covers the per-project and process-local capacity limits and slot release.
- The hardening described above is covered on the same disposable server: `packages/auth-service/src/pg/trusted-connection.pgtest.ts` (effective search path before any statement of ours under a poisoned role default, URL options and `PGOPTIONS`; the pooled path; `createrole_self_grant`) and, in `provisioner.pgtest.ts`, provenance (unmarked, wrongly marked and managed roles, for each of the five; only an admin with `ADMIN OPTION` can set the marker, and `_app` cannot change it), repair of the settings on `_app`, `_rt`, `_anon` and `_user` (and their stored password re-applied on `_app`/`_rt`), refusal of settings on `_own` and of expiry or attribute drift on the `NOLOGIN` roles, membership/`INHERIT`/`SET`/`ADMIN OPTION` verification, `_rt` holding no privilege of its own, an unexpected `public` owner, the maintenance-schema refusal, the closed-until-committed database (a crash recovery, a refusal that leaves it closed, an upgrade that never closes it), the auth recheck in the queue, `recoverCredentials` (repair, bounded, never adopts, unrecoverable states) and a normal re-drive over ordinary tenant tables, RLS, sequences, views and functions.
