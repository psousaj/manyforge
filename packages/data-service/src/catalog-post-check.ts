import { errorCodeOf, refuse, rowsOf } from "./gate-support";
import { AUTH_HELPER_SCHEMA, PLATFORM_SCHEMA, PUBLIC_SCHEMA, deriveDataNames, type DataNames } from "./names";
import type { LockClient } from "./project-lock";
import { LEDGER_POLICY_INSERT, LEDGER_POLICY_SELECT } from "./sql";
import { verifyDisciplinedSession } from "./session-discipline";

/**
 * The pinned catalog post-check (ADR 0009, Block 2, requirements 1 and 5): after the tenant SQL and the
 * session discipline, and inside the same transaction, the platform reads the catalogs of the project
 * database and compares them with the exact layout of the version the project was provisioned at. Any
 * violation means the caller rolls the transaction back, so nothing the migration did is committed.
 *
 * **Version match.** Checks live in a map keyed by the layout version (`schema_version`, see
 * `DATA_SCHEMA_VERSION`). Only version 1 exists; any other version (including one that is merely
 * newer or older) is refused with `post_check_version_unsupported` before a query is sent, so a
 * migration is never judged by a rule newer or older than the database it runs on. **v1 is frozen**:
 * its expectations (the platform layout, the allowed ACLs, the function bodies) are written out in this
 * module and are not derived from `sql.ts`. A layout change bumps `DATA_SCHEMA_VERSION` and adds a v2
 * here in the same change; a unit test fails when they diverge, and another compares the frozen v1
 * layout with the text the provisioner actually runs.
 *
 * **How it reads.** `verifyDisciplinedSession` first (trusted search path by an operator-free read, then
 * `_app` on `mfd_<h>`, `READ COMMITTED`, not read-only, project lock held). Then **one** read-only
 * statement (one snapshot), every catalog and function `pg_catalog`-qualified, every comparison on
 * explicitly typed text, every parameter typed. Each check is made distinct and ordered by code and
 * object in the C collation **before** it is cut to its 21 smallest rows, then the union is made distinct,
 * ordered the same way and cut again: duplicates never take a slot, the cut is deterministic, and
 * `truncated` is true exactly when there are more than 20 distinct violations. **Server work is not
 * bounded**: a project with an enormous catalog costs what it costs, limited by the `statement_timeout`
 * that `restoreSessionDiscipline` pinned for the transaction (60 s by default).
 *
 * **What v1 checks** (a "non-system schema" is any schema but `pg_catalog`, `information_schema`,
 * `pg_toast` and per-session `pg_temp_N` / `pg_toast_temp_N`):
 * - `rls_not_enabled`, `rls_not_forced`: every ordinary or partitioned table in a non-system schema.
 * - `relation_kind_forbidden`: no materialized view or foreign table.
 * - `schema_forbidden`: no schema but `public`, `auth` and `manyforge`.
 * - `owner_forbidden`: everything in `public` (relations, functions, types other than a relation's row
 *   and array types, which follow the relation, operators, collations, conversions, operator classes and
 *   families, text search configurations and dictionaries, extended statistics) is owned by `_app`.
 * - `security_definer_forbidden`: no `SECURITY DEFINER` function outside `auth` and `manyforge`.
 * - `function_setting_forbidden`: a function's own settings (`proconfig`) are `search_path` only.
 * - `rule_forbidden`: no rule other than a view's `_RETURN` (a materialized view's own `_RETURN` is not
 *   reported again: it is already `relation_kind_forbidden`).
 * - `view_not_security_invoker`: every view has `security_invoker = true`.
 * - `acl_forbidden` (relations, functions, types), `column_acl_forbidden`, `default_acl_forbidden`: the
 *   effective ACL (`COALESCE(acl, acldefault(...))`, so an object that was never granted anything is
 *   judged by what PostgreSQL gives it) names only `_app`, `_anon` and `_user` (and the owner), carries no
 *   grant option, and grants only table `SELECT`/`INSERT`/`UPDATE`/`DELETE` or sequence `USAGE`/`SELECT`.
 *   Nothing else is allowed: not `TRUNCATE`, `REFERENCES`, `TRIGGER` or `MAINTAIN`, not sequence `UPDATE`,
 *   not a column `REFERENCES`, not `_rt`, not `PUBLIC` on a table. Default privileges are judged for
 *   `_own` and `_app` only (the provisioner's own predicate) and by the same rule.
 * - `deferrable_trigger_forbidden`: **no non-internal deferrable trigger** (`tgdeferrable AND NOT
 *   tgisinternal`, that is, a `CREATE CONSTRAINT TRIGGER ... DEFERRABLE`) in any non-system schema.
 * - `deferrable_constraint_forbidden`: **no deferrable constraint** (`pg_constraint.condeferrable`: unique,
 *   primary key, foreign key, exclusion) on any relation in a non-system schema. **A v1 migration cannot
 *   use `DEFERRABLE`**, not even `DEFERRABLE INITIALLY IMMEDIATE`. (Constraint triggers are reported by the
 *   previous code, not twice.) See "Deferred tenant code" below for why.
 * - `cast_function_forbidden`: defence in depth: no cast whose function (`castfunc`) is outside
 *   `pg_catalog`. Label: `<source type> as <target type>`.
 * - `foreign_key_coercion_forbidden`: **every foreign key needs no coercion at all.** For each key column
 *   pair, the referencing column's base type (domains resolved) must be the right input type of the
 *   PK = FK equality operator (`conpfeqop`) and the referenced column's the left one, and each side's own
 *   equality operator (`conppeqop`, `conffeqop`) must take exactly that side's type twice; a missing
 *   operator is a violation. This is an end-state rule: it holds whatever the cast catalog looks like
 *   afterwards. It is **deliberately strict**: it also rejects a foreign key between `varchar` columns, one
 *   between `varchar` and `text`, and one on an enum, array, range or composite key, because their equality
 *   operators take `text`, `anyenum`, `anyarray`, ... and not the column's type. Matching integer widths
 *   (`smallint`/`int`/`bigint`, which have cross-type operators), `uuid`, `text` and domains over them pass.
 * - `tenant_function_dependency_forbidden`: no extended statistics, index expression or predicate,
 *   partition key expression, CHECK constraint, column default or generated column on a relation in a
 *   non-system schema depends (`pg_depend`, directly or through an operator's implementing function) on a
 *   function outside `pg_catalog`, `auth` and `manyforge` (the last two are the platform's own and pinned by
 *   the layout; the ADR's `default auth.uid()` convention passes). Built-in functions leave no `pg_depend`
 *   row, so the same objects built on them pass. Label: `<kind> <schema.table[.name]>`. See "Deferred tenant
 *   code" below for why.
 * - `role_change_detected`: this backend holds a lock above `AccessShareLock` on `pg_authid`,
 *   `pg_db_role_setting` or `pg_auth_members`. See "Roles' credentials" below.
 * - `extension_forbidden`: `plpgsql` is the only extension.
 * - `role_setting_forbidden`, `role_setting_missing`: no setting on a managed role (`_own`, `_app`,
 *   `_anon`, `_user`, `_rt`) other than `search_path=public` for `_app` and `_rt` in this database, and
 *   that entry **must be present** for `_app` and `_rt` (a missing one is `role_setting_missing`).
 *   Database-wide and `ALL`-role settings are not judged: they are not ManyForge's.
 * - `large_object_present`: `pg_largeobject_metadata` is empty.
 * - `platform_layout_drift`: see "What `platform_layout_drift` compares" below.
 * - `database_size_exceeded`: `pg_database_size` is within `maxDatabaseBytes` (default 1 GiB).
 *
 * **What `platform_layout_drift` compares, exactly.** The set of objects in `auth` and `manyforge`, and
 * for each object only the attributes listed, as one canonical description; the sets must be equal
 * (anything missing, anything extra, and anything whose description differs is drift, reported by the
 * object's label, once):
 * - schemas `public`, `auth`, `manyforge`: owner (`public`: `pg_database_owner`) and the ACL (entries
 *   other than the owner's, as `grantee:PRIVILEGE`, with grant options marked). **Not** compared: the
 *   schema's comment or any other attribute.
 * - every relation in `auth` and `manyforge` (the ledger, its primary-key index, its identity sequence;
 *   nothing else may exist): kind, owner, row-security enabled/forced flags and ACL. **Not** compared:
 *   storage parameters, tablespace, persistence, comments, the index definition beyond the constraint below,
 *   the sequence's start/increment, column defaults.
 * - the ledger's columns: name, type and modifier, `NOT NULL`, identity kind, in order. **Not** compared:
 *   defaults and collations.
 * - the ledger's constraints: type, name and key columns. **Not** compared: the expression of a check.
 * - the ledger's triggers: the names of non-internal triggers (none may exist).
 * - the ledger's policies: name, command, permissive flag, roles, `USING` and `WITH CHECK` expressions.
 * - types in `auth` and `manyforge`: kind and owner of the ledger's row and array types (nothing else may
 *   exist).
 * - the functions `auth.uid()`, `auth.role()`, `manyforge.apply(sql text)` (nothing else may exist):
 *   owner, language, `SECURITY DEFINER` flag, settings, volatility, return type, ACL and the trimmed body.
 *   **Not** compared: cost, parallel safety, `STRICT`, leak-proofness, comments.
 * - any other kind of object in those two schemas (operators, collations, conversions, operator classes
 *   and families, text search configurations and dictionaries, extended statistics): its existence and
 *   owner; none may exist.
 * Everything else about those objects is outside v1's reach. (The provisioner's re-run re-applies the
 * schema and function definitions, the grants, the ledger's row-security flags and its two policies; it does
 * not repair the other attributes, and nothing here promises it does.)
 *
 * **Deferred tenant code (why these rules exist).** `restoreSessionDiscipline` runs `SET CONSTRAINTS ALL
 * IMMEDIATE`, which fires the queued deferred events, and any tenant code that runs then can itself run
 * `SET CONSTRAINTS ... DEFERRED` and cause a new event to be queued for `COMMIT`. That event runs after the
 * discipline, this post-check, the ledger insert and the delta, and none of them can see it. Routes
 * **observed on PostgreSQL 16.16 and 17.12** (`migration-gate.pgtest.ts` keeps each of them):
 * 1. a deferrable constraint trigger;
 * 2. a deferred foreign-key check whose key columns differ in type and are coerced through an implicit cast
 *    that uses a tenant function (the check calls that function, which re-defers);
 * 3. H2, the same with an end state that has no cast, no deferrable constraint and no deferrable trigger:
 *    `ALTER CONSTRAINT ... NOT DEFERRABLE` is not blocked by an event queued on the *referenced* table, and
 *    tenant code running during step 2 can make another key deferrable, defer, queue an event on its
 *    referenced table and make it non-deferrable again;
 * 4. **H3, the same with no cast and no coercion: the planner.** When a deferred foreign-key event is
 *    planned again (an `ALTER CONSTRAINT` invalidated the check's cached plan), the planner loads the
 *    referencing and referenced tables' stored expressions and constant-folds them, which **calls a tenant
 *    `IMMUTABLE` function** (and an `IMMUTABLE` plpgsql function may call a volatile one that does the real
 *    work). Observed per object kind: **extended statistics expressions** are evaluated on every planning of
 *    a query on the table (once the statistics are built by `ANALYZE`), which gave a call during step 2 and
 *    another at `COMMIT`; **CHECK constraints** are evaluated when `constraint_exclusion` is `on`, or
 *    `partition` for an inheritance parent, and not at all when it is `off`; **index expressions and
 *    predicates, partition key expressions, column defaults and generated columns** were observed to run only
 *    when they are built (index and partition key: cached with the relcache entry, not re-evaluated after
 *    `ALTER`, rename, `REINDEX` or table invalidation in the same backend), so the index variant of the H3
 *    route made no call during step 2 or at `COMMIT`. They are in the rule anyway: the planner's behaviour
 *    is not a contract (a fresh backend evaluates a cached expression when it first plans), and the request
 *    sessions of the project are such backends.
 * Operator classes are *not* a route: creating one needs superuser (42501, checked).
 *
 * **What v1 does, and what it does not claim.** An end-state rule cannot prove the trigger queue is empty,
 * and this check does not claim it. It closes the **known routes**: the deferral rules
 * (`deferrable_constraint_forbidden`, `deferrable_trigger_forbidden`) stop the ordinary ones;
 * `foreign_key_coercion_forbidden` (with `cast_function_forbidden` in depth) removes the cast route and the
 * coercion step in H2; `tenant_function_dependency_forbidden` removes the tenant functions the planner could
 * fold, so a queued foreign-key check has no tenant function to reach through its own tables; and the
 * discipline pins `constraint_exclusion = off`, which keeps the planner from touching CHECK constraints at
 * all (before and after step 2, since tenant code in step 2 can set it back). **Completeness is unproven.**
 * The list of stored expressions the planner folds, and the list of things a deferred event can reach, are
 * from observation and reasoning about PostgreSQL, not from a specification. Not examined, and not
 * excluded by anything here: policies and views (believed not to be reached by the foreign-key check, which
 * runs without row security; not tested), domain CHECK constraints, triggers' `WHEN` clauses, and any
 * function the planner or executor might call that this module has not thought of. The mandatory post-commit
 * re-check and hold (ADR 0009, `docs/data.md` requirement 10) is the backstop for routes these rules miss.
 *
 * **Roles' credentials.** `pg_authid` (passwords, validity, login flags) is not readable by `_app`, so this
 * check cannot read that a migration ran `ALTER ROLE _app PASSWORD ...` (a role may change its own
 * password) or changed a role setting. It detects the *act* instead: a change to a role's password, its
 * settings or its memberships updates `pg_authid`, `pg_db_role_setting` or `pg_auth_members`, and the
 * backend that did it keeps a lock above `AccessShareLock` on that catalog until its transaction ends
 * (released with the change if it is rolled back to a savepoint). `role_change_detected` reports such a
 * lock held by this backend. The evidence (`migration-gate.pgtest.ts`, both majors): self `ALTER ROLE ...
 * PASSWORD`, `ALTER ROLE ... SET`, `ALTER ROLE ... IN DATABASE ... SET` and `RESET` are detected, including
 * from a function and from a released savepoint; an ordinary migration (tables, indexes, policies,
 * functions, views, sequences, grants, default privileges, comments, ownership attempts) holds none of
 * them, and this post-check's own reads take `AccessShareLock` only. **Limits:** it is the trace of the act
 * in this transaction, not a read of the value; it covers these three shared catalogs only; it relies on
 * PostgreSQL keeping catalog-update locks to the end of the transaction (observed, not documented
 * behaviour, which is why both majors are tested). **It also depends on no tenant code running at
 * `COMMIT`**: a lock taken by code that runs after this check is not seen by it. That is exactly what the
 * rules above are for (deferral, foreign-key coercion, tenant functions in stored expressions, and the
 * `constraint_exclusion` pin), so `role_change_detected` holding pre-commit is only as strong as those
 * rules, whose completeness is unproven. After commit, the mandatory admin check of `_app`'s stored verifier
 * (`docs/data.md` requirement 9) is the only detection of role and credential changes.
 *
 * **The PUBLIC `EXECUTE` default, explicitly.** PostgreSQL grants `EXECUTE` on every new function, and
 * `USAGE` on every new type, to `PUBLIC`. The provisioner does not change that default (and this module
 * must not rely on it being changed), so every function `_app` creates in `public` is executable by
 * anyone who can reach the schema: `_anon`, `_user` and `_app` (`PUBLIC` has `USAGE` on nothing else;
 * `_rt` has no `USAGE` on `public`). v1 therefore **tolerates** `EXECUTE` (functions) and `USAGE` (types)
 * for `PUBLIC`, `_app`, `_anon` and `_user` without grant option, which also admits the common
 * `REVOKE EXECUTE ... FROM PUBLIC; GRANT EXECUTE ... TO _user`. It rejects any other grantee (for
 * example `_rt`), any other privilege and any grant option. It does **not** make a function safe to
 * expose: a function reachable by `_anon` is only as safe as its body (and it must not be
 * `SECURITY DEFINER`, which is checked).
 *
 * **What it does not do.** It does not parse SQL, judge policy contents on tenant tables, constraints,
 * column defaults or what a function body does, does not examine languages, foreign servers,
 * publications, the database's or the schemas' own ACLs beyond the three platform schemas, database-wide
 * settings, or other roles. It reads the catalogs at one moment: state a later statement or another
 * session changes after it is not covered, which is why it runs last before the ledger insert and the
 * delta check, under the project lock. `object` is a bounded, control- and format-character-free label of
 * a catalog object, chosen partly by the tenant: return it only to the authenticated management caller
 * (ADR 0009).
 */

/** Largest number of violations returned. */
export const MAX_POST_CHECK_VIOLATIONS = 20;
/** Quota used when the caller names none: 1 GiB. */
export const DEFAULT_POST_CHECK_MAX_DATABASE_BYTES = 1_073_741_824;
const MAX_OBJECT_CHARS = 200;

export const POST_CHECK_VIOLATION_CODES = [
  "rls_not_enabled",
  "rls_not_forced",
  "relation_kind_forbidden",
  "schema_forbidden",
  "owner_forbidden",
  "security_definer_forbidden",
  "function_setting_forbidden",
  "rule_forbidden",
  "view_not_security_invoker",
  "acl_forbidden",
  "column_acl_forbidden",
  "default_acl_forbidden",
  "extension_forbidden",
  "role_setting_forbidden",
  "role_setting_missing",
  "deferrable_trigger_forbidden",
  "deferrable_constraint_forbidden",
  "cast_function_forbidden",
  "foreign_key_coercion_forbidden",
  "tenant_function_dependency_forbidden",
  "role_change_detected",
  "large_object_present",
  "platform_layout_drift",
  "database_size_exceeded",
] as const;
export type PostCheckViolationCode = (typeof POST_CHECK_VIOLATION_CODES)[number];
const KNOWN_CODES: ReadonlySet<string> = new Set(POST_CHECK_VIOLATION_CODES);

export type PostCheckViolation = {
  readonly code: PostCheckViolationCode;
  /** A bounded label such as `public.todos`, when the violation is about one object. Tenant-influenced: sanitized, not trusted. */
  readonly object?: string;
};

export type PostCheckOptions = {
  /** The layout version the project was provisioned at (`schema_version`). Only 1 exists. */
  readonly schemaVersion: number;
  /** Quota for `pg_database_size`, in bytes: a positive safe integer. Default {@link DEFAULT_POST_CHECK_MAX_DATABASE_BYTES}. */
  readonly maxDatabaseBytes?: number;
};

export type PostCheckResult =
  | { readonly ok: true; readonly schemaVersion: number }
  | {
      readonly ok: false;
      readonly code: "post_check_violations";
      /** At most {@link MAX_POST_CHECK_VIOLATIONS}, ordered by code then object. */
      readonly violations: readonly PostCheckViolation[];
      /** True when there were more than {@link MAX_POST_CHECK_VIOLATIONS}. */
      readonly truncated: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "post_check_version_unsupported" | "post_check_precondition_failed" | "post_check_query_failed";
      /** PostgreSQL SQLSTATE or Node error code of the underlying failure, when there is one. Never a message. */
      readonly errorCode?: string;
    };

// --------------------------------------------------------------------------------------------------
// v1: the frozen expectations. Written out on purpose; see the module comment.
// --------------------------------------------------------------------------------------------------

/** Bodies of the three platform functions as v1 froze them (compared after trimming). */
export const V1_FUNCTION_BODIES = Object.freeze({
  uid: "SELECT NULLIF(pg_catalog.current_setting('manyforge.uid', true), '')",
  role: "SELECT NULLIF(pg_catalog.current_setting('manyforge.role', true), '')",
  apply: "BEGIN EXECUTE sql; END",
});

type AclEntry = readonly [grantee: string, privilege: string];

/** The text the SQL below builds for an ACL: entries sorted by grantee then privilege (C order), owner entry excluded. */
function aclText(entries: readonly AclEntry[]): string {
  return [...entries]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([grantee, privilege]) => `${grantee}:${privilege}`)
    .join(",");
}

/**
 * The exact set of canonical descriptions of the objects ManyForge puts in `public`, `auth` and
 * `manyforge` at layout version 1. The SQL below describes what is really there in the same format and
 * the post-check requires the two sets to be equal. Exported for tests.
 */
export function platformLayoutV1(names: DataNames): readonly string[] {
  const { ownerRole: own, appRole: app, anonRole: anon, userRole: user } = names;
  const fn = (label: string, rest: { lang: string; volatile: string; ret: string; acl: readonly AclEntry[]; body: string }): string =>
    `function ${label}|owner=${own} lang=${rest.lang} secdef=false config=- volatile=${rest.volatile} ret=${rest.ret} acl=${aclText(rest.acl)} body=${rest.body}`;
  const helperAcl: readonly AclEntry[] = [[app, "EXECUTE"], [anon, "EXECUTE"], [user, "EXECUTE"]];
  const ledger = `${PLATFORM_SCHEMA}.migrations`;
  return Object.freeze([
    `schema ${PUBLIC_SCHEMA}|owner=pg_database_owner acl=${aclText([[app, "CREATE"], [app, "USAGE"], [anon, "USAGE"], [user, "USAGE"]])}`,
    `schema ${AUTH_HELPER_SCHEMA}|owner=${own} acl=${aclText([[app, "USAGE"], [anon, "USAGE"], [user, "USAGE"]])}`,
    `schema ${PLATFORM_SCHEMA}|owner=${own} acl=${aclText([[app, "USAGE"]])}`,
    `relation ${ledger}|kind=r owner=${own} rls=true/true acl=${aclText([[app, "INSERT"], [app, "SELECT"]])}`,
    `relation ${PLATFORM_SCHEMA}.migrations_pkey|kind=i owner=${own} rls=false/false acl=`,
    `relation ${PLATFORM_SCHEMA}.migrations_seq_seq|kind=S owner=${own} rls=false/false acl=`,
    `columns ${ledger}|id:text:true:-,checksum:bytea:true:-,applied_at:timestamp with time zone:true:-,seq:bigint:true:a`,
    `constraints ${ledger}|p:migrations_pkey:{1}`,
    `triggers ${ledger}|-`,
    `policy ${ledger} ${LEDGER_POLICY_SELECT}|cmd=r permissive=true roles=${app} using=true check=-`,
    `policy ${ledger} ${LEDGER_POLICY_INSERT}|cmd=a permissive=true roles=${app} using=- check=true`,
    `type ${PLATFORM_SCHEMA}.migrations|typtype=c owner=${own}`,
    `type ${PLATFORM_SCHEMA}._migrations|typtype=b owner=${own}`,
    fn(`${AUTH_HELPER_SCHEMA}.uid()`, { lang: "sql", volatile: "s", ret: "text", acl: helperAcl, body: V1_FUNCTION_BODIES.uid }),
    fn(`${AUTH_HELPER_SCHEMA}.role()`, { lang: "sql", volatile: "s", ret: "text", acl: helperAcl, body: V1_FUNCTION_BODIES.role }),
    fn(`${PLATFORM_SCHEMA}.apply(sql text)`, { lang: "plpgsql", volatile: "v", ret: "void", acl: [[app, "EXECUTE"]], body: V1_FUNCTION_BODIES.apply }),
  ]);
}

// --------------------------------------------------------------------------------------------------
// v1 SQL. Parameters: $1 app, $2 own, $3 anon, $4 user, $5 rt, $6 max database bytes, $7 layout.
// --------------------------------------------------------------------------------------------------

const T = "pg_catalog.text";
const APP = `$1::${T}`;
const OWN = `$2::${T}`;
const ANON = `$3::${T}`;
const USER = `$4::${T}`;
const RT = `$5::${T}`;
const CHAR = `pg_catalog."char"`;
const C = `COLLATE pg_catalog."C"`;
/** Roles an ACL may name (besides the owner). `PUBLIC` is not among them: see {@link granteeNotAllowed}. */
const REQUEST_ROLES = `ARRAY[${APP}, ${ANON}, ${USER}]`;
const DML = `ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']::${T}[]`;
const SEQ_PRIVS = `ARRAY['USAGE', 'SELECT']::${T}[]`;
const COLUMN_PRIVS = `ARRAY['SELECT', 'INSERT', 'UPDATE']::${T}[]`;
const EXECUTE_ONLY = `ARRAY['EXECUTE']::${T}[]`;
const USAGE_ONLY = `ARRAY['USAGE']::${T}[]`;
const PLATFORM_SCHEMAS = `('${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}')`;
const PLATFORM_SCHEMA_ARRAY = `ARRAY['${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}']::${T}[]`;

/** `PUBLIC` is grantee 0; `pg_get_userbyid(0)` is "unknown (OID=0)", which is never an allowed name. */
function granteeLabel(column: string): string {
  return `CASE WHEN ${column} = 0::pg_catalog.oid THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(${column})::${T} END`;
}
function granteeNotAllowed(column: string, publicOk: boolean): string {
  const role = `pg_catalog.pg_get_userbyid(${column})::${T} <> ALL (${REQUEST_ROLES})`;
  return publicOk ? `(${column} <> 0::pg_catalog.oid AND ${role})` : role;
}

/** True when some ACL entry (other than the owner's) is outside what is allowed. `acl` is NULL for "never granted". */
function aclViolation(args: { acl: string; owner: string; objtype: string; privs: string; publicOk: boolean }): string {
  return `EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(COALESCE(${args.acl}, pg_catalog.acldefault(${args.objtype}, ${args.owner}))) AS a
     WHERE a.grantee <> ${args.owner}
       AND (a.is_grantable
            OR ${granteeNotAllowed("a.grantee", args.publicOk)}
            OR a.privilege_type::${T} <> ALL (${args.privs})))`;
}

/** The canonical ACL text (see `aclText`) of an object: owner entry excluded, entries sorted in the C collation. */
function aclDescription(acl: string, owner: string, objtype: string): string {
  return `(SELECT COALESCE(pg_catalog.string_agg(${granteeLabel("a.grantee")} || ':' || a.privilege_type::${T} || CASE WHEN a.is_grantable THEN '+' ELSE '' END,
                                                 ',' ORDER BY ${granteeLabel("a.grantee")} ${C}, a.privilege_type::${T} ${C}), '')
             FROM pg_catalog.aclexplode(COALESCE(${acl}, pg_catalog.acldefault(${objtype}, ${owner}))) AS a
            WHERE a.grantee <> ${owner})`;
}

const userName = (oid: string): string => `pg_catalog.pg_get_userbyid(${oid})::${T}`;
const quoted = (nsp: string, name: string): string =>
  `pg_catalog.quote_ident(${nsp}) || '.' || pg_catalog.quote_ident(${name}::${T})`;

/** Catalogs whose objects belong to a schema and have an owner (besides relations, functions and types, which have their own handling). */
const OWNED_CATALOGS: readonly { readonly label: string; readonly catalog: string; readonly name: string; readonly nsp: string; readonly owner: string }[] = [
  { label: "operator", catalog: "pg_operator", name: "oprname", nsp: "oprnamespace", owner: "oprowner" },
  { label: "collation", catalog: "pg_collation", name: "collname", nsp: "collnamespace", owner: "collowner" },
  { label: "conversion", catalog: "pg_conversion", name: "conname", nsp: "connamespace", owner: "conowner" },
  { label: "opclass", catalog: "pg_opclass", name: "opcname", nsp: "opcnamespace", owner: "opcowner" },
  { label: "opfamily", catalog: "pg_opfamily", name: "opfname", nsp: "opfnamespace", owner: "opfowner" },
  { label: "tsconfig", catalog: "pg_ts_config", name: "cfgname", nsp: "cfgnamespace", owner: "cfgowner" },
  { label: "tsdict", catalog: "pg_ts_dict", name: "dictname", nsp: "dictnamespace", owner: "dictowner" },
  { label: "statistics", catalog: "pg_statistic_ext", name: "stxname", nsp: "stxnamespace", owner: "stxowner" },
];

/**
 * `fn_deps` (a CTE of the statement) lists the objects whose stored expressions call a function outside `pg_catalog` and the two
 * platform schemas (pinned system objects leave no `pg_depend` row); an operator counts through the function that implements it.
 * `dom_base` lists every domain with each type above it, so the ultimate base type is the row whose base is not itself a domain.
 * (No comments inside the statement: it is checked as text.)
 */

/** The base type of a type OID expression: itself, or what a chain of domains ends in (`dom_base` is the statement's recursive CTE). */
function baseType(expression: string): string {
  return `COALESCE((SELECT d.base FROM dom_base d JOIN pg_catalog.pg_type bt ON bt.oid = d.base AND bt.typtype::${T} <> 'd' WHERE d.typ = ${expression}), ${expression})`;
}

/**
 * One check, made distinct and ordered **before** it is cut: the 21 smallest distinct `(code, object)` pairs
 * in the C collation. That makes the cut deterministic and lets duplicates (two rows for one label, such
 * as a drifted object's "expected" and "actual" lines) never take a slot another violation needs; the
 * smallest 20 distinct violations overall are always among the per-check 21 smallest.
 */
function limited(select: string): string {
  return `(SELECT x.code AS code, x.object AS object
     FROM (SELECT DISTINCT b.code AS code, pg_catalog.left(b.object, ${String(MAX_OBJECT_CHARS * 2)}) AS object
             FROM (${select}) AS b(code, object)) x
    ORDER BY x.code ${C}, x.object ${C}
    LIMIT ${String(MAX_POST_CHECK_VIOLATIONS + 1)})`;
}

function buildV1Sql(): string {
  const ctes = `WITH RECURSIVE ns AS (
  SELECT n.oid AS oid, n.nspname::${T} AS name, n.nspowner AS nspowner, n.nspacl AS nspacl
    FROM pg_catalog.pg_namespace n
   WHERE n.nspname::${T} <> ALL (ARRAY['pg_catalog', 'information_schema', 'pg_toast']::${T}[])
     AND n.nspname::${T} !~ '^pg_(toast_)?temp_[0-9]+$'
), rels AS (
  SELECT c.oid AS oid, c.relname AS relname, c.relkind AS relkind, c.relowner AS relowner, c.relacl AS relacl,
         c.relrowsecurity AS relrowsecurity, c.relforcerowsecurity AS relforcerowsecurity, c.reloptions AS reloptions,
         n.name AS nsp, ${quoted("n.name", "c.relname")} AS label
    FROM pg_catalog.pg_class c JOIN ns n ON n.oid = c.relnamespace
), procs AS (
  SELECT p.oid AS oid, p.proname AS proname, p.proowner AS proowner, p.proacl AS proacl, p.prosecdef AS prosecdef,
         p.proconfig AS proconfig, p.prolang AS prolang, p.provolatile AS provolatile, p.prorettype AS prorettype, p.prosrc AS prosrc,
         n.name AS nsp,
         ${quoted("n.name", "p.proname")} || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')' AS label,
         n.name || '.' || p.proname::${T} || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')' AS plain_label
    FROM pg_catalog.pg_proc p JOIN ns n ON n.oid = p.pronamespace
), types AS (
  SELECT t.oid AS oid, t.typname AS typname, t.typowner AS typowner, t.typacl AS typacl, t.typtype AS typtype,
         t.typrelid AS typrelid, t.typelem AS typelem, t.typcategory AS typcategory,
         n.name AS nsp, ${quoted("n.name", "t.typname")} AS label
    FROM pg_catalog.pg_type t JOIN ns n ON n.oid = t.typnamespace
), dom_base(typ, base) AS (
  SELECT t.oid, t.typbasetype FROM pg_catalog.pg_type t WHERE t.typtype::${T} = 'd'
  UNION ALL
  SELECT d.typ, t.typbasetype FROM dom_base d JOIN pg_catalog.pg_type t ON t.oid = d.base WHERE t.typtype::${T} = 'd'
), fn_deps(classid, objid) AS (
  SELECT d.classid, d.objid FROM pg_catalog.pg_depend d
   WHERE d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                  WHERE p.oid = d.refobjid AND n.nspname::${T} <> ALL (ARRAY['pg_catalog', '${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}']::${T}[]))
  UNION ALL
  SELECT d.classid, d.objid FROM pg_catalog.pg_depend d
   WHERE d.refclassid = 'pg_catalog.pg_operator'::pg_catalog.regclass
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_proc p ON p.oid = o.oprcode JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                  WHERE o.oid = d.refobjid AND n.nspname::${T} <> ALL (ARRAY['pg_catalog', '${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}']::${T}[]))
), platform_actual AS (
  SELECT 'schema ' || n.name || '|owner=' || ${userName("n.nspowner")} || ' acl=' || ${aclDescription("n.nspacl", "n.nspowner", `'n'::${CHAR}`)} AS d
    FROM ns n WHERE n.name IN ('${PUBLIC_SCHEMA}', '${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}')
  UNION ALL
  SELECT 'relation ' || r.nsp || '.' || r.relname::${T} || '|kind=' || r.relkind::${T} || ' owner=' || ${userName("r.relowner")}
         || ' rls=' || r.relrowsecurity::${T} || '/' || r.relforcerowsecurity::${T}
         || ' acl=' || ${aclDescription("r.relacl", "r.relowner", `(CASE WHEN r.relkind::${T} = 'S' THEN 's' ELSE 'r' END)::${CHAR}`)}
    FROM rels r WHERE r.nsp IN ${PLATFORM_SCHEMAS}
  UNION ALL
  SELECT 'columns ' || r.nsp || '.' || r.relname::${T} || '|'
         || (SELECT COALESCE(pg_catalog.string_agg(at.attname::${T} || ':' || pg_catalog.format_type(at.atttypid, at.atttypmod) || ':' || at.attnotnull::${T}
                                                    || ':' || CASE WHEN at.attidentity::${T} = '' THEN '-' ELSE at.attidentity::${T} END, ',' ORDER BY at.attnum), '-')
               FROM pg_catalog.pg_attribute at WHERE at.attrelid = r.oid AND at.attnum > 0 AND NOT at.attisdropped)
    FROM rels r WHERE r.nsp IN ${PLATFORM_SCHEMAS} AND r.relkind::${T} IN ('r', 'p')
  UNION ALL
  SELECT 'constraints ' || r.nsp || '.' || r.relname::${T} || '|'
         || (SELECT COALESCE(pg_catalog.string_agg(k.contype::${T} || ':' || k.conname::${T} || ':' || k.conkey::${T}, ',' ORDER BY k.conname::${T} ${C}), '-')
               FROM pg_catalog.pg_constraint k WHERE k.conrelid = r.oid)
    FROM rels r WHERE r.nsp IN ${PLATFORM_SCHEMAS} AND r.relkind::${T} IN ('r', 'p')
  UNION ALL
  SELECT 'triggers ' || r.nsp || '.' || r.relname::${T} || '|'
         || (SELECT COALESCE(pg_catalog.string_agg(g.tgname::${T}, ',' ORDER BY g.tgname::${T} ${C}), '-')
               FROM pg_catalog.pg_trigger g WHERE g.tgrelid = r.oid AND NOT g.tgisinternal)
    FROM rels r WHERE r.nsp IN ${PLATFORM_SCHEMAS} AND r.relkind::${T} IN ('r', 'p')
  UNION ALL
  SELECT 'policy ' || r.nsp || '.' || r.relname::${T} || ' ' || o.polname::${T} || '|cmd=' || o.polcmd::${T} || ' permissive=' || o.polpermissive::${T}
         || ' roles=' || (SELECT COALESCE(pg_catalog.string_agg(${granteeLabel("x.role_oid")}, ',' ORDER BY ${granteeLabel("x.role_oid")} ${C}), '-')
                            FROM pg_catalog.unnest(o.polroles) AS x(role_oid))
         || ' using=' || COALESCE(pg_catalog.pg_get_expr(o.polqual, o.polrelid), '-')
         || ' check=' || COALESCE(pg_catalog.pg_get_expr(o.polwithcheck, o.polrelid), '-')
    FROM pg_catalog.pg_policy o JOIN rels r ON r.oid = o.polrelid WHERE r.nsp IN ${PLATFORM_SCHEMAS}
  UNION ALL
  SELECT 'type ' || t.nsp || '.' || t.typname::${T} || '|typtype=' || t.typtype::${T} || ' owner=' || ${userName("t.typowner")}
    FROM types t WHERE t.nsp IN ${PLATFORM_SCHEMAS}
  UNION ALL
  SELECT 'function ' || p.plain_label || '|owner=' || ${userName("p.proowner")}
         || ' lang=' || (SELECT l.lanname::${T} FROM pg_catalog.pg_language l WHERE l.oid = p.prolang)
         || ' secdef=' || p.prosecdef::${T}
         || ' config=' || COALESCE(pg_catalog.array_to_string(p.proconfig, ';'), '-')
         || ' volatile=' || p.provolatile::${T}
         || ' ret=' || pg_catalog.format_type(p.prorettype, NULL)
         || ' acl=' || ${aclDescription("p.proacl", "p.proowner", `'f'::${CHAR}`)}
         || ' body=' || pg_catalog.btrim(p.prosrc)
    FROM procs p WHERE p.nsp IN ${PLATFORM_SCHEMAS}
${OWNED_CATALOGS.map(
  (c) => `  UNION ALL
  SELECT 'object ${c.label} ' || n.name || '.' || x.${c.name}::${T} || '|owner=' || ${userName(`x.${c.owner}`)}
    FROM pg_catalog.${c.catalog} x JOIN ns n ON n.oid = x.${c.nsp} WHERE n.name IN ${PLATFORM_SCHEMAS}`,
).join("\n")}
)`;

  const branches: string[] = [
    // --- row level security, relation kinds, schemas ---
    `SELECT (CASE WHEN NOT r.relrowsecurity THEN 'rls_not_enabled' ELSE 'rls_not_forced' END)::${T} AS code, r.label AS object
       FROM rels r WHERE r.relkind::${T} IN ('r', 'p') AND NOT (r.relrowsecurity AND r.relforcerowsecurity)`,
    `SELECT 'relation_kind_forbidden'::${T}, r.label FROM rels r WHERE r.relkind::${T} IN ('m', 'f')`,
    `SELECT 'schema_forbidden'::${T}, pg_catalog.quote_ident(n.name) FROM ns n
      WHERE n.name <> ALL (ARRAY['${PUBLIC_SCHEMA}', '${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}']::${T}[])`,
    // --- ownership of everything in public ---
    `SELECT 'owner_forbidden'::${T}, r.label FROM rels r WHERE r.nsp = '${PUBLIC_SCHEMA}' AND ${userName("r.relowner")} <> ${APP}`,
    `SELECT 'owner_forbidden'::${T}, p.label FROM procs p WHERE p.nsp = '${PUBLIC_SCHEMA}' AND ${userName("p.proowner")} <> ${APP}`,
    // A relation's row type and its array type follow the relation's owner (reported through the relation), so they are not listed again.
    `SELECT 'owner_forbidden'::${T}, t.label FROM types t
      WHERE t.nsp = '${PUBLIC_SCHEMA}' AND ${userName("t.typowner")} <> ${APP}
        AND t.typrelid = 0::pg_catalog.oid
        AND NOT (t.typcategory::${T} = 'A' AND EXISTS (SELECT 1 FROM pg_catalog.pg_type e WHERE e.oid = t.typelem AND e.typrelid <> 0::pg_catalog.oid))`,
    ...OWNED_CATALOGS.map(
      (c) => `SELECT 'owner_forbidden'::${T}, ${quoted("n.name", `x.${c.name}`)}
       FROM pg_catalog.${c.catalog} x JOIN ns n ON n.oid = x.${c.nsp}
      WHERE n.name = '${PUBLIC_SCHEMA}' AND ${userName(`x.${c.owner}`)} <> ${APP}`,
    ),
    // --- functions ---
    `SELECT 'security_definer_forbidden'::${T}, p.label FROM procs p WHERE p.prosecdef AND p.nsp <> ALL (${PLATFORM_SCHEMA_ARRAY})`,
    `SELECT 'function_setting_forbidden'::${T}, p.label FROM procs p
      WHERE p.proconfig IS NOT NULL
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.proconfig) AS c(setting) WHERE pg_catalog.split_part(c.setting, '=', 1) <> 'search_path')`,
    // --- rules and views ---
    `SELECT 'rule_forbidden'::${T}, r.label FROM pg_catalog.pg_rewrite w JOIN rels r ON r.oid = w.ev_class
      WHERE NOT (w.rulename::${T} = '_RETURN' AND w.ev_type::${T} = '1' AND r.relkind::${T} IN ('v', 'm'))`,
    `SELECT 'view_not_security_invoker'::${T}, r.label FROM rels r
      WHERE r.relkind::${T} = 'v'
        AND NOT COALESCE((SELECT pg_catalog.bool_or(CASE WHEN pg_catalog.split_part(o.option, '=', 1) = 'security_invoker'
                                                         THEN pg_catalog.split_part(o.option, '=', 2)::pg_catalog.bool END)
                            FROM pg_catalog.unnest(r.reloptions) AS o(option)), false)`,
    // --- effective ACLs ---
    `SELECT 'acl_forbidden'::${T}, r.label FROM rels r
      WHERE r.relkind::${T} IN ('r', 'p', 'v', 'S')
        AND ${aclViolation({
          acl: "r.relacl",
          owner: "r.relowner",
          objtype: `(CASE WHEN r.relkind::${T} = 'S' THEN 's' ELSE 'r' END)::${CHAR}`,
          privs: `(CASE WHEN r.relkind::${T} = 'S' THEN ${SEQ_PRIVS} ELSE ${DML} END)`,
          publicOk: false,
        })}`,
    `SELECT 'acl_forbidden'::${T}, p.label FROM procs p
      WHERE ${aclViolation({ acl: "p.proacl", owner: "p.proowner", objtype: `'f'::${CHAR}`, privs: EXECUTE_ONLY, publicOk: true })}`,
    `SELECT 'acl_forbidden'::${T}, t.label FROM types t
      WHERE ${aclViolation({ acl: "t.typacl", owner: "t.typowner", objtype: `'T'::${CHAR}`, privs: USAGE_ONLY, publicOk: true })}`,
    `SELECT 'column_acl_forbidden'::${T}, r.label || '.' || pg_catalog.quote_ident(at.attname::${T})
       FROM rels r JOIN pg_catalog.pg_attribute at ON at.attrelid = r.oid
      WHERE r.relkind::${T} IN ('r', 'p', 'v') AND at.attnum > 0 AND NOT at.attisdropped AND at.attacl IS NOT NULL
        AND EXISTS (SELECT 1 FROM pg_catalog.aclexplode(at.attacl) AS a
                     WHERE a.is_grantable OR ${granteeNotAllowed("a.grantee", false)} OR a.privilege_type::${T} <> ALL (${COLUMN_PRIVS}))`,
    // Mirrors the provisioner's assertNoStrangerDefaults for tables and sequences, and applies the same rule to functions and types.
    `SELECT 'default_acl_forbidden'::${T}, ${userName("d.defaclrole")} || ' in ' || COALESCE(
              (SELECT pg_catalog.quote_ident(n.name) FROM ns n WHERE n.oid = d.defaclnamespace), 'all schemas')
       FROM pg_catalog.pg_default_acl d
      WHERE ${userName("d.defaclrole")} = ANY (ARRAY[${OWN}, ${APP}])
        AND EXISTS (SELECT 1 FROM pg_catalog.aclexplode(d.defaclacl) AS a
                     WHERE a.grantee <> d.defaclrole
                       AND (a.is_grantable
                            OR CASE d.defaclobjtype::${T}
                                 WHEN 'r' THEN ${granteeNotAllowed("a.grantee", false)} OR a.privilege_type::${T} <> ALL (${DML})
                                 WHEN 'S' THEN ${granteeNotAllowed("a.grantee", false)} OR a.privilege_type::${T} <> ALL (${SEQ_PRIVS})
                                 WHEN 'f' THEN ${granteeNotAllowed("a.grantee", true)} OR a.privilege_type::${T} <> ALL (${EXECUTE_ONLY})
                                 WHEN 'T' THEN ${granteeNotAllowed("a.grantee", true)} OR a.privilege_type::${T} <> ALL (${USAGE_ONLY})
                                 ELSE true END))`,
    // --- extensions, settings, large objects, platform layout, size ---
    // A deferrable trigger is user code that can be queued to run at COMMIT, after every check (see the module comment).
    `SELECT 'deferrable_trigger_forbidden'::${T}, r.label || '.' || pg_catalog.quote_ident(g.tgname::${T})
       FROM pg_catalog.pg_trigger g JOIN rels r ON r.oid = g.tgrelid
      WHERE g.tgdeferrable AND NOT g.tgisinternal`,
    // Every deferrable constraint (unique, primary key, foreign key, exclusion) on a tenant relation: its deferred check can run tenant
    // code (a foreign-key check runs a tenant cast function) at COMMIT. Constraint triggers have their own code above.
    `SELECT 'deferrable_constraint_forbidden'::${T}, r.label || '.' || pg_catalog.quote_ident(k.conname::${T})
       FROM pg_catalog.pg_constraint k JOIN rels r ON r.oid = k.conrelid
      WHERE k.condeferrable AND k.contype::${T} <> 't'`,
    // The end-state rule behind the coercion cases: a foreign key must need no coercion at all. For every key column the base type
    // (domains resolved) of the referencing column must be the right input of the PK = FK operator, the referenced column's the left one,
    // and each side's own equality operator takes exactly that side's type twice. A missing operator is a violation.
    `SELECT 'foreign_key_coercion_forbidden'::${T}, r.label || '.' || pg_catalog.quote_ident(k.conname::${T})
       FROM pg_catalog.pg_constraint k JOIN rels r ON r.oid = k.conrelid
      WHERE k.contype::${T} = 'f'
        AND EXISTS (
          SELECT 1
            FROM ROWS FROM (pg_catalog.unnest(k.conkey), pg_catalog.unnest(k.confkey), pg_catalog.unnest(k.conpfeqop),
                            pg_catalog.unnest(k.conppeqop), pg_catalog.unnest(k.conffeqop)) AS u(fk_att, pk_att, pf, pp, ff)
            JOIN pg_catalog.pg_attribute fa ON fa.attrelid = k.conrelid AND fa.attnum = u.fk_att
            JOIN pg_catalog.pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.pk_att
            LEFT JOIN pg_catalog.pg_operator o_pf ON o_pf.oid = u.pf
            LEFT JOIN pg_catalog.pg_operator o_pp ON o_pp.oid = u.pp
            LEFT JOIN pg_catalog.pg_operator o_ff ON o_ff.oid = u.ff
           WHERE NOT COALESCE(
                 ${baseType("o_pf.oprleft")} = ${baseType("pa.atttypid")} AND ${baseType("o_pf.oprright")} = ${baseType("fa.atttypid")}
             AND ${baseType("o_pp.oprleft")} = ${baseType("pa.atttypid")} AND ${baseType("o_pp.oprright")} = ${baseType("pa.atttypid")}
             AND ${baseType("o_ff.oprleft")} = ${baseType("fa.atttypid")} AND ${baseType("o_ff.oprright")} = ${baseType("fa.atttypid")},
                 false))`,
    // The planner evaluates tenant functions that sit in stored expressions (see the module comment): extended statistics on every
    // planning, a CHECK constraint when constraint_exclusion applies, and an index, partition key, default or generated column when its
    // expression is built. None may call a function outside pg_catalog and the platform's schemas.
    `SELECT 'tenant_function_dependency_forbidden'::${T},
            CASE WHEN a.attgenerated::${T} <> '' THEN 'generated column ' ELSE 'default ' END || r.label || '.' || pg_catalog.quote_ident(a.attname::${T})
       FROM fn_deps f
       JOIN pg_catalog.pg_attrdef ad ON ad.oid = f.objid
       JOIN rels r ON r.oid = ad.adrelid
       JOIN pg_catalog.pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
      WHERE f.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
     UNION ALL
     SELECT 'tenant_function_dependency_forbidden'::${T}, 'check ' || r.label || '.' || pg_catalog.quote_ident(k.conname::${T})
       FROM fn_deps f
       JOIN pg_catalog.pg_constraint k ON k.oid = f.objid
       JOIN rels r ON r.oid = k.conrelid
      WHERE f.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass
     UNION ALL
     SELECT 'tenant_function_dependency_forbidden'::${T}, 'index ' || r.label || '.' || pg_catalog.quote_ident(ic.relname::${T})
       FROM fn_deps f
       JOIN pg_catalog.pg_index i ON i.indexrelid = f.objid
       JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
       JOIN rels r ON r.oid = i.indrelid
      WHERE f.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
     UNION ALL
     SELECT 'tenant_function_dependency_forbidden'::${T}, 'partition key ' || r.label
       FROM fn_deps f
       JOIN rels r ON r.oid = f.objid
      WHERE f.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND r.relkind::${T} = 'p'
     UNION ALL
     SELECT 'tenant_function_dependency_forbidden'::${T}, 'statistics ' || r.label || '.' || pg_catalog.quote_ident(st.stxname::${T})
       FROM fn_deps f
       JOIN pg_catalog.pg_statistic_ext st ON st.oid = f.objid
       JOIN rels r ON r.oid = st.stxrelid
      WHERE f.classid = 'pg_catalog.pg_statistic_ext'::pg_catalog.regclass`,
    // Defence in depth: a cast whose function is not in pg_catalog is tenant code that implicit coercions (such as a foreign-key check) run.
    `SELECT 'cast_function_forbidden'::${T}, pg_catalog.format_type(c.castsource, NULL) || ' as ' || pg_catalog.format_type(c.casttarget, NULL)
       FROM pg_catalog.pg_cast c
       JOIN pg_catalog.pg_proc p ON p.oid = c.castfunc
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE c.castfunc <> 0::pg_catalog.oid AND n.nspname::${T} <> 'pg_catalog'`,
    // This backend's own locks on the shared role catalogs, above AccessShareLock: the trace a password, role-setting or membership
    // change leaves until the transaction ends (see the module comment). The post-check's own reads take AccessShareLock only.
    `SELECT 'role_change_detected'::${T}, pg_catalog.quote_ident(c.relname::${T})
       FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_class c ON c.oid = l.relation
      WHERE l.locktype::${T} = 'relation' AND l.pid = pg_catalog.pg_backend_pid() AND l.granted
        AND l.mode::${T} <> 'AccessShareLock'
        AND l.relation = ANY (ARRAY[pg_catalog.to_regclass('pg_catalog.pg_authid'::${T})::pg_catalog.oid,
                                    pg_catalog.to_regclass('pg_catalog.pg_db_role_setting'::${T})::pg_catalog.oid,
                                    pg_catalog.to_regclass('pg_catalog.pg_auth_members'::${T})::pg_catalog.oid])`,
    `SELECT 'extension_forbidden'::${T}, pg_catalog.quote_ident(e.extname::${T}) FROM pg_catalog.pg_extension e WHERE e.extname::${T} <> 'plpgsql'`,
    `SELECT 'role_setting_forbidden'::${T}, pg_catalog.quote_ident(r.rolname::${T})
       FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
      WHERE r.rolname::${T} = ANY (ARRAY[${APP}, ${OWN}, ${ANON}, ${USER}, ${RT}])
        AND NOT (s.setdatabase = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname::${T} = pg_catalog.current_database()::${T})
                 AND r.rolname::${T} = ANY (ARRAY[${APP}, ${RT}])
                 AND s.setconfig = ARRAY['search_path=${PUBLIC_SCHEMA}']::${T}[])`,
    `SELECT 'role_setting_missing'::${T}, pg_catalog.quote_ident(r.rolname::${T})
       FROM pg_catalog.pg_roles r
      WHERE r.rolname::${T} = ANY (ARRAY[${APP}, ${RT}])
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s
                         WHERE s.setrole = r.oid
                           AND s.setdatabase = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname::${T} = pg_catalog.current_database()::${T})
                           AND s.setconfig @> ARRAY['search_path=${PUBLIC_SCHEMA}']::${T}[])`,
    `SELECT 'large_object_present'::${T}, NULL::${T} WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_largeobject_metadata)`,
    `SELECT 'platform_layout_drift'::${T}, pg_catalog.split_part(x.d, '|', 1) FROM (
        (SELECT a.d FROM platform_actual a EXCEPT SELECT e.d FROM pg_catalog.unnest($7::${T}[]) AS e(d))
        UNION ALL
        (SELECT e.d FROM pg_catalog.unnest($7::${T}[]) AS e(d) EXCEPT SELECT a.d FROM platform_actual a)) x`,
    `SELECT 'database_size_exceeded'::${T}, NULL::${T} WHERE pg_catalog.pg_database_size(pg_catalog.current_database()) > $6::pg_catalog.int8`,
  ];

  // Each check is cut at 21 rows, then the union is made distinct, ordered and cut again: bounded and deterministic.
  return `${ctes}
SELECT d.code AS code, d.object AS object FROM (
  SELECT DISTINCT u.code AS code, pg_catalog.left(u.object, ${String(MAX_OBJECT_CHARS * 2)}) AS object FROM (
${branches.map(limited).join("\n    UNION ALL\n")}
  ) u
) d
ORDER BY d.code ${C}, d.object ${C}
LIMIT ${String(MAX_POST_CHECK_VIOLATIONS + 1)}`;
}

type PostCheckDefinition = {
  readonly version: number;
  readonly sql: string;
  readonly parameters: (names: DataNames, maxDatabaseBytes: number) => unknown[];
};

const V1: PostCheckDefinition = Object.freeze({
  version: 1,
  sql: buildV1Sql(),
  parameters: (names, maxDatabaseBytes) => [
    names.appRole,
    names.ownerRole,
    names.anonRole,
    names.userRole,
    names.runtimeRole,
    String(maxDatabaseBytes),
    [...platformLayoutV1(names)],
  ],
});

/** A `Map`, not an object: a version such as `"__proto__"` or `"toString"` must never find anything. */
const POST_CHECKS: ReadonlyMap<number, PostCheckDefinition> = new Map([[V1.version, V1]]);
/** The layout versions a post-check exists for. A unit test requires `DATA_SCHEMA_VERSION` to be among them. */
export const POST_CHECK_SCHEMA_VERSIONS: readonly number[] = Object.freeze([...POST_CHECKS.keys()]);

/** The fixed statement of a version, for tests. Undefined for a version that has none. */
export function postCheckSql(schemaVersion: number): string | undefined {
  return POST_CHECKS.get(schemaVersion)?.sql;
}

/**
 * Control characters (C0, DEL, C1), format characters (which include the bidirectional controls and
 * zero-width characters), line and paragraph separators and lone surrogates become `?`, so a label cannot
 * reorder, hide or break the text it is shown in. The result is cut to {@link MAX_OBJECT_CHARS} characters.
 */
const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

function sanitizeObject(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const chars: string[] = [];
  for (const char of value) {
    chars.push(UNSAFE_CHARACTER.test(char) ? "?" : char);
    if (chars.length === MAX_OBJECT_CHARS) break;
  }
  return chars.join("");
}

/**
 * Runs the pinned catalog post-check for `options.schemaVersion` on the migration transaction's
 * connection (the project's `_app` login, after `restoreSessionDiscipline`). Read-only. Anything but
 * `{ ok: true }` means the caller rolls back. See the module comment for exactly what v1 checks and does
 * not. Programming errors (a non-canonical project id, a quota that is not a positive safe integer)
 * throw before any query; every database condition is a fixed code.
 */
export async function runPostCheck(client: LockClient, projectId: string, options: PostCheckOptions): Promise<PostCheckResult> {
  const names = deriveDataNames(projectId);
  // Each option is read once.
  const schemaVersion: unknown = options.schemaVersion;
  const requested: unknown = options.maxDatabaseBytes;
  const quota: unknown = requested === undefined ? DEFAULT_POST_CHECK_MAX_DATABASE_BYTES : requested;
  if (typeof quota !== "number" || !Number.isSafeInteger(quota) || quota <= 0) {
    throw new RangeError("maxDatabaseBytes must be a positive safe integer");
  }
  const definition = typeof schemaVersion === "number" ? POST_CHECKS.get(schemaVersion) : undefined;
  if (definition === undefined) return refuse("post_check_version_unsupported");

  const session = await verifyDisciplinedSession(client, projectId);
  if (!session.ok) {
    return session.code === "session_statement_failed"
      ? refuse("post_check_query_failed", session.errorCode)
      : refuse("post_check_precondition_failed");
  }

  let result: { rows?: unknown };
  try {
    result = await client.query(definition.sql, definition.parameters(names, quota));
  } catch (error) {
    return refuse("post_check_query_failed", errorCodeOf(error));
  }
  const rows = rowsOf(result);
  if (rows === undefined || rows.length > MAX_POST_CHECK_VIOLATIONS + 1) return refuse("post_check_query_failed");

  // The statement returns the 21 smallest distinct (code, object) pairs: more than 20 means there are more than 20.
  const truncated = rows.length > MAX_POST_CHECK_VIOLATIONS;
  const violations: PostCheckViolation[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const row = (typeof raw === "object" && raw !== null ? raw : {}) as { code?: unknown; object?: unknown };
    // A code this build does not know is not trusted: fail closed rather than pass it on.
    if (typeof row.code !== "string" || !KNOWN_CODES.has(row.code)) return refuse("post_check_query_failed");
    const code = row.code as PostCheckViolationCode;
    const object = sanitizeObject(row.object);
    // Sanitising can make two different labels equal: report each pair once.
    const key = `${code}\u0000${object ?? ""}\u0000${object === undefined ? "n" : "o"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    violations.push(object === undefined ? { code } : { code, object });
  }
  if (rows.length === 0) return { ok: true, schemaVersion: definition.version };
  return { ok: false, code: "post_check_violations", violations: violations.slice(0, MAX_POST_CHECK_VIOLATIONS), truncated };
}
