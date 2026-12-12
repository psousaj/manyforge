import type { Client } from "pg";

/** Role membership options (`GRANT ... WITH INHERIT/SET`) need PostgreSQL 16. */
export const MIN_POSTGRES_VERSION_NUM = 160000;

/** Why an admin connection may not be used to provision. Nothing has been changed when one is returned. */
export type AdminPreflightFailure = "admin_role_unsafe" | "postgres_unsupported";

/**
 * Verifies the admin role is safe to run with: on PostgreSQL 16 or newer, holding CREATEDB and
 * CREATEROLE, not a superuser, no BYPASSRLS, not a member (directly or indirectly) of any
 * superuser or BYPASSRLS role or of pg_execute_server_program / pg_read_server_files /
 * pg_write_server_files, connected as itself (session_user = current_user), and the maintenance
 * database's `public` schema is not creatable by PUBLIC or by any role but its owner (and this admin).
 * Shared by every provisioner (auth and data) so they apply one rule. Run it on a session whose
 * search path was pinned first ({@link assertTrustedSession}).
 */
export async function checkAdminRole(client: Pick<Client, "query">): Promise<AdminPreflightFailure | undefined> {
  const { rows } = await client.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    version_num: number;
    same_user: boolean;
    in_unsafe_role: boolean;
    in_host_role: boolean;
    maintenance_writable: boolean;
  }>(
    `SELECT r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole,
            pg_catalog.current_setting('server_version_num')::pg_catalog.int4 AS version_num,
            (session_user = current_user) AS same_user,
            EXISTS (SELECT 1 FROM pg_catalog.pg_roles o
                     WHERE o.oid <> r.oid AND (o.rolsuper OR o.rolbypassrls)
                       AND pg_catalog.pg_has_role(r.oid, o.oid, 'MEMBER')) AS in_unsafe_role,
            (pg_catalog.pg_has_role(r.oid, 'pg_execute_server_program', 'MEMBER')
             OR pg_catalog.pg_has_role(r.oid, 'pg_read_server_files', 'MEMBER')
             OR pg_catalog.pg_has_role(r.oid, 'pg_write_server_files', 'MEMBER')) AS in_host_role,
            -- In the maintenance database: only the schema's owner (and this admin) may create in public.
            EXISTS (SELECT 1
                      FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
                     WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE'
                       AND a.grantee <> n.nspowner AND a.grantee <> r.oid) AS maintenance_writable
       FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
  );
  const role = rows[0];
  if (
    !role ||
    role.rolsuper ||
    role.rolbypassrls ||
    !role.rolcreatedb ||
    !role.rolcreaterole ||
    !role.same_user ||
    role.in_unsafe_role ||
    role.in_host_role ||
    role.maintenance_writable
  ) {
    return "admin_role_unsafe";
  }
  if (role.version_num < MIN_POSTGRES_VERSION_NUM) return "postgres_unsupported";
  return undefined;
}

/** PostgreSQL SQLSTATE or Node error code of a failure, when it has one. Never a message. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Same URL, different database. */
export function withDatabase(databaseUrl: string, database: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}
