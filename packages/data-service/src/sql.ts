import { AUTH_HELPER_SCHEMA, PLATFORM_SCHEMA, PUBLIC_SCHEMA, quoteIdentifier, type DataNames } from "./names";

/** Policies on the migrations ledger. Fixed names, so the provisioner can tell ours from a stranger's. */
export const LEDGER_POLICY_SELECT = "migrations_app_select";
export const LEDGER_POLICY_INSERT = "migrations_app_insert";

/** Attributes every role gets. Only usable in CREATE ROLE (a CREATEROLE admin may not name some in ALTER ROLE). */
export const ROLE_ATTRIBUTES = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

type Quoted = {
  readonly own: string;
  readonly app: string;
  readonly anon: string;
  readonly user: string;
  readonly pub: string;
  readonly auth: string;
  readonly platform: string;
};

function quoted(names: DataNames): Quoted {
  return {
    own: quoteIdentifier(names.ownerRole),
    app: quoteIdentifier(names.appRole),
    anon: quoteIdentifier(names.anonRole),
    user: quoteIdentifier(names.userRole),
    pub: quoteIdentifier(PUBLIC_SCHEMA),
    auth: quoteIdentifier(AUTH_HELPER_SCHEMA),
    platform: quoteIdentifier(PLATFORM_SCHEMA),
  };
}

/**
 * Platform SQL run inside the project database as `_own` (the admin session does `SET LOCAL ROLE`),
 * in one transaction. Idempotent: schemas and the ledger are created if missing, functions are
 * replaced with the same text, and every grant is first reset for the roles we manage and then
 * re-issued. Nothing is dropped.
 *
 * `public` stays owned by `pg_database_owner` (that is, `_own`): `_app` is given USAGE and CREATE on it
 * and nothing else, so it cannot re-grant access to the request roles. Making `_app` the owner is
 * possible in PostgreSQL 17, but needs `_own` to be able to SET ROLE to `_app` and gives `_app` the
 * power to grant CREATE on `public` to anyone, so it was not chosen.
 */
export function platformSetupSql(names: DataNames): readonly string[] {
  const q = quoted(names);
  return [
    // --- public: closed to everyone but the roles below -------------------------------------
    `REVOKE ALL ON SCHEMA ${q.pub} FROM PUBLIC`,
    `REVOKE ALL ON SCHEMA ${q.pub} FROM ${q.app}, ${q.anon}, ${q.user}`,
    `GRANT USAGE, CREATE ON SCHEMA ${q.pub} TO ${q.app}`,
    `GRANT USAGE ON SCHEMA ${q.pub} TO ${q.anon}, ${q.user}`,

    // --- auth: identity helpers read by policies ---------------------------------------------
    `CREATE SCHEMA IF NOT EXISTS ${q.auth} AUTHORIZATION ${q.own}`,
    `REVOKE ALL ON SCHEMA ${q.auth} FROM PUBLIC`,
    `REVOKE ALL ON SCHEMA ${q.auth} FROM ${q.app}, ${q.anon}, ${q.user}`,
    `GRANT USAGE ON SCHEMA ${q.auth} TO ${q.app}, ${q.anon}, ${q.user}`,
    // Both are SECURITY INVOKER and schema-qualified (NULLIF is syntax, not a function, so it cannot be
    // qualified or shadowed), so a changed search_path cannot redirect them.
    `CREATE OR REPLACE FUNCTION ${q.auth}.uid() RETURNS text LANGUAGE sql STABLE SECURITY INVOKER
       AS $fn$ SELECT NULLIF(pg_catalog.current_setting('manyforge.uid', true), '') $fn$`,
    `CREATE OR REPLACE FUNCTION ${q.auth}.role() RETURNS text LANGUAGE sql STABLE SECURITY INVOKER
       AS $fn$ SELECT NULLIF(pg_catalog.current_setting('manyforge.role', true), '') $fn$`,
    ...["uid", "role"].flatMap((fn) => [
      `REVOKE ALL ON FUNCTION ${q.auth}.${fn}() FROM PUBLIC`,
      `REVOKE ALL ON FUNCTION ${q.auth}.${fn}() FROM ${q.app}, ${q.anon}, ${q.user}`,
      `GRANT EXECUTE ON FUNCTION ${q.auth}.${fn}() TO ${q.app}, ${q.anon}, ${q.user}`,
    ]),

    // --- manyforge: the migrations ledger and the wrapper Block 2 applies migrations through ---
    `CREATE SCHEMA IF NOT EXISTS ${q.platform} AUTHORIZATION ${q.own}`,
    `REVOKE ALL ON SCHEMA ${q.platform} FROM PUBLIC`,
    `REVOKE ALL ON SCHEMA ${q.platform} FROM ${q.app}, ${q.anon}, ${q.user}`,
    `GRANT USAGE ON SCHEMA ${q.platform} TO ${q.app}`,
    `CREATE TABLE IF NOT EXISTS ${q.platform}.migrations (
       id text PRIMARY KEY,
       checksum bytea NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now(),
       seq bigint GENERATED ALWAYS AS IDENTITY
     )`,
    `ALTER TABLE ${q.platform}.migrations ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${q.platform}.migrations FORCE ROW LEVEL SECURITY`,
    `REVOKE ALL ON TABLE ${q.platform}.migrations FROM PUBLIC`,
    `REVOKE ALL ON TABLE ${q.platform}.migrations FROM ${q.app}, ${q.anon}, ${q.user}`,
    // Append-only for _app: no UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER, and no policy for them either.
    `GRANT SELECT, INSERT ON TABLE ${q.platform}.migrations TO ${q.app}`,
    `CREATE OR REPLACE FUNCTION ${q.platform}.apply(sql text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER
       AS $fn$ BEGIN EXECUTE sql; END $fn$`,
    `REVOKE ALL ON FUNCTION ${q.platform}.apply(text) FROM PUBLIC`,
    `REVOKE ALL ON FUNCTION ${q.platform}.apply(text) FROM ${q.app}, ${q.anon}, ${q.user}`,
    `GRANT EXECUTE ON FUNCTION ${q.platform}.apply(text) TO ${q.app}`,
  ];
}

/** CREATE POLICY has no IF NOT EXISTS and nothing is dropped, so the provisioner creates or alters by name. */
export function ledgerPolicySql(names: DataNames, existing: ReadonlySet<string>): readonly string[] {
  const q = quoted(names);
  const table = `${q.platform}.migrations`;
  return [
    existing.has(LEDGER_POLICY_SELECT)
      ? `ALTER POLICY ${LEDGER_POLICY_SELECT} ON ${table} TO ${q.app} USING (true)`
      : `CREATE POLICY ${LEDGER_POLICY_SELECT} ON ${table} FOR SELECT TO ${q.app} USING (true)`,
    existing.has(LEDGER_POLICY_INSERT)
      ? `ALTER POLICY ${LEDGER_POLICY_INSERT} ON ${table} TO ${q.app} WITH CHECK (true)`
      : `CREATE POLICY ${LEDGER_POLICY_INSERT} ON ${table} FOR INSERT TO ${q.app} WITH CHECK (true)`,
  ];
}

/**
 * Default privileges for what `_app` creates in `public`, run with `SET LOCAL ROLE _app` by the
 * admin on a platform-only session. Reset first, so a pre-existing entry cannot keep a privilege we
 * never grant (TRUNCATE, REFERENCES, TRIGGER, MAINTAIN).
 */
export function defaultPrivilegesSql(names: DataNames): readonly string[] {
  const q = quoted(names);
  const target = `FOR ROLE ${q.app} IN SCHEMA ${q.pub}`;
  return [
    `ALTER DEFAULT PRIVILEGES ${target} REVOKE ALL ON TABLES FROM ${q.anon}, ${q.user}`,
    `ALTER DEFAULT PRIVILEGES ${target} REVOKE ALL ON SEQUENCES FROM ${q.anon}, ${q.user}`,
    `ALTER DEFAULT PRIVILEGES ${target} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${q.anon}, ${q.user}`,
    `ALTER DEFAULT PRIVILEGES ${target} GRANT USAGE, SELECT ON SEQUENCES TO ${q.anon}, ${q.user}`,
  ];
}
