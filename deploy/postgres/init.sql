-- Applied on every start by the entrypoint, as the postgres role over a private unix socket. Idempotent.
\getenv admin_password MF_PG_ADMIN_PASSWORD
-- psql expands :'admin_password' as an already-quoted SQL literal; postgres.conf suppresses error-statement logging during init.

-- ManyForge's one platform login: it creates and repairs tenant roles and databases but is not a superuser, cannot bypass RLS and
-- cannot replicate. ManyForge's own preflight (checkAdminRole) refuses to run with anything more.
SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mf_admin') AS create_admin \gset
\if :create_admin
  CREATE ROLE mf_admin LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS;
\endif
ALTER ROLE mf_admin LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'admin_password';

-- Nobody connects to the maintenance databases by default; only mf_admin may use `postgres`.
REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO mf_admin;

-- Cancelling or terminating backends of the roles it created (never a superuser's), and per-database settings that need the SET privilege.
GRANT pg_signal_backend TO mf_admin;
-- Tenant owners can revoke CONNECT to their own database. The monitor still needs database statistics to enforce quotas.
GRANT pg_read_all_stats TO mf_admin;
GRANT SET ON PARAMETER temp_file_limit TO mf_admin;

-- No superuser can authenticate with a password at all: the only way in is the local peer line, from inside this container.
ALTER ROLE postgres PASSWORD NULL;
