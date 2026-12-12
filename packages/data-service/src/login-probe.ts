import { Client } from "pg";

/**
 * Whether a connection string (a tenant role's own login, not a privileged one) can log in and run
 * a trivial statement, within 5 s. Used to verify credentials after a recovery; never returns an
 * error message, which could carry host details.
 */
export async function loginWorks(connectionString: string): Promise<boolean> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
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
