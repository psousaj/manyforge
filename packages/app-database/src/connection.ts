import { Client } from "pg";
import type { AppDatabaseNames } from "./names";

/** The gate listens on PostgreSQL's usual port (docs/deploy-docker.md). */
export const APP_DATABASE_PORT = 5432;

/**
 * The connection URL a tenant workload receives as `DATABASE_URL`: `postgres://mfp_<h>:<password>@<gate ip>:5432/mfp_<h>?sslmode=disable`.
 * The host is the gate's IP literal (no DNS is involved); TLS is off because the path is an internal two-member network (ADR 0014). It holds the
 * password: build it where it is needed and never log it.
 */
export function appDatabaseUrl(input: {
  readonly address: string;
  readonly port?: number;
  readonly names: Pick<AppDatabaseNames, "database" | "role">;
  readonly password: string;
}): string {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(input.address)) throw new RangeError("address must be an IPv4 literal");
  const port = input.port ?? APP_DATABASE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("port must be an integer from 1 to 65535");
  return `postgres://${encodeURIComponent(input.names.role)}:${encodeURIComponent(input.password)}@${input.address}:${port}/${encodeURIComponent(input.names.database)}?sslmode=disable`;
}

/** The strings that must never appear in a log, a response or a stored plaintext: the whole URL and the bare password. */
export function appDatabaseSecrets(url: string, password: string): readonly string[] {
  return [url, password];
}

/**
 * The URL an API may show: the same shape as {@link appDatabaseUrl} with the password replaced by `****`. It is built
 * from non-secret inputs only (the role and database names and the gate address), never from a password.
 */
export function appDatabaseRedactedUrl(input: {
  readonly address: string;
  readonly port?: number;
  readonly names: Pick<AppDatabaseNames, "database" | "role">;
}): string {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(input.address)) throw new RangeError("address must be an IPv4 literal");
  const port = input.port ?? APP_DATABASE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("port must be an integer from 1 to 65535");
  return `postgres://${encodeURIComponent(input.names.role)}:****@${input.address}:${port}/${encodeURIComponent(input.names.database)}?sslmode=disable`;
}

/**
 * Whether a connection string (a tenant role's own login, never a privileged one) can log in and run a trivial statement, within 5 s. Never
 * returns an error message, which could carry host details.
 */
export async function loginWorks(connectionString: string): Promise<boolean> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 5_000, application_name: "manyforge-appdb-probe" });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}
