/**
 * The numbers of the per-project app databases (ADR 0014). Owner-approved defaults: 1 GiB per database and 10 GiB in total (a new 50 GB
 * disk is planned, which is when the total goes up).
 */
export const GIB = 1024 * 1024 * 1024;
export const DEFAULT_DATABASE_QUOTA_BYTES = 1 * GIB;
export const DEFAULT_TOTAL_QUOTA_BYTES = 10 * GIB;
/** A database is flagged (`get_database`, the runtime status) from this share of its quota. */
export const QUOTA_WARN_RATIO = 0.8;
/** The role's `CONNECTION LIMIT`: an app's pool is at most 4 (the guide says so), plus one for a migration or an operator. */
export const ROLE_CONNECTION_LIMIT = 5;
/** Per-database defaults the admin sets on the role (`ALTER ROLE ... IN DATABASE ... SET`). A tenant may change the first two for its own session; `temp_file_limit` is superuser-only. */
export const ROLE_DATABASE_SETTINGS: Readonly<Record<string, string>> = Object.freeze({
  statement_timeout: "30s",
  idle_in_transaction_session_timeout: "60s",
  temp_file_limit: "64MB",
});
