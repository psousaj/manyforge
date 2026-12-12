import { Client, type ClientConfig, type Pool, type PoolClient } from "pg";

/**
 * The only namespaces a privileged (admin, owner or project-database) provisioning session may
 * resolve names through: the system catalog first, and the session's temporary schema last (so a
 * temporary relation can never shadow a catalog one). Never `public`, never the role's or the
 * database's own default.
 */
export const TRUSTED_SEARCH_PATH = "pg_catalog, pg_temp";
const TRUSTED_STARTUP_OPTION = "-c search_path=pg_catalog,pg_temp";
const SAFE_ROLE = /^[A-Za-z0-9_]{1,63}$/;

export class UntrustedSessionError extends Error {
  override readonly name = "UntrustedSessionError";
  constructor() {
    super("the session's search_path could not be pinned to the trusted namespaces");
  }
}

/**
 * Connection string with the trusted search path as a startup option, appended **after** any
 * `options` the URL already carries (PostgreSQL applies `-c` options in order, so ours is the last
 * word; a startup option also outranks role and database defaults). `options` given to the
 * connection by `PGOPTIONS` are not consulted by node-postgres once the URL names `options`.
 * `database` and `role` replace the URL's database and add `-c role=<role>` (a validated name).
 */
export function trustedConnectionString(
  databaseUrl: string,
  options: { readonly database?: string; readonly role?: string } = {},
): string {
  const url = new URL(databaseUrl);
  if (options.database !== undefined) url.pathname = `/${encodeURIComponent(options.database)}`;
  const parts: string[] = [];
  const existing = url.searchParams.get("options");
  if (existing !== null && existing !== "") parts.push(existing);
  if (options.role !== undefined) {
    if (!SAFE_ROLE.test(options.role)) throw new RangeError("unsafe role name");
    parts.push(`-c role=${options.role}`);
  }
  parts.push(TRUSTED_STARTUP_OPTION);
  url.searchParams.set("options", parts.join(" "));
  return url.toString();
}

function isTrusted(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const items = value.split(",").map((item) => item.trim());
  return items.length === 2 && items[0] === "pg_catalog" && items[1] === "pg_temp";
}

/**
 * Pins and verifies the session's search path. The first statement a session runs must be this
 * one: it names only a schema-qualified function and literals, so it resolves the same under any
 * search path. (The startup option from {@link trustedConnectionString} already applies before any
 * statement; this makes it independent of how the connection was configured.) Throws
 * {@link UntrustedSessionError} when the effective value is not exactly the trusted one.
 */
export async function assertTrustedSession(client: Pick<Client, "query">): Promise<void> {
  const set = await client.query<{ sp: string }>(
    `SELECT pg_catalog.set_config('search_path', '${TRUSTED_SEARCH_PATH}', false) AS sp`,
  );
  const seen = await client.query<{ sp: string }>("SELECT pg_catalog.current_setting('search_path') AS sp");
  if (!isTrusted(set.rows[0]?.sp) || !isTrusted(seen.rows[0]?.sp)) throw new UntrustedSessionError();
}

/**
 * For the admin session that creates roles: PostgreSQL 16's `createrole_self_grant` would give the
 * creating admin `INHERIT` and/or `SET` on every role it creates, whatever the operator configured
 * for the login. The session overrides it to empty (the creator keeps only ADMIN OPTION) and the
 * effective value is verified. A no-op below PostgreSQL 16, which the preflight refuses anyway.
 */
export async function hardenAdminSession(client: Pick<Client, "query">): Promise<void> {
  const { rows } = await client.query<{ v: number; g: string | null }>(
    `SELECT pg_catalog.current_setting('server_version_num')::pg_catalog.int4 AS v,
            CASE WHEN pg_catalog.current_setting('server_version_num')::pg_catalog.int4 >= 160000
                 THEN pg_catalog.set_config('createrole_self_grant', '', false) END AS g`,
  );
  const row = rows[0];
  if (row === undefined) throw new UntrustedSessionError();
  if (row.v >= 160000) {
    const effective = await client.query<{ g: string }>("SELECT pg_catalog.current_setting('createrole_self_grant') AS g");
    if (row.g !== "" || effective.rows[0]?.g !== "") throw new UntrustedSessionError();
  }
}

/**
 * A pooled admin connection whose search path is verified before the caller runs anything. A
 * connection that cannot be pinned is destroyed, never returned to the pool.
 */
export async function acquireTrusted(pool: Pool, harden: boolean): Promise<PoolClient> {
  const client = await pool.connect();
  try {
    await assertTrustedSession(client);
    if (harden) await hardenAdminSession(client);
    return client;
  } catch (error) {
    client.release(true);
    throw error;
  }
}

/** A connected client with the same guarantees, for the owner-role and project-database sessions. */
export async function openTrustedClient(
  databaseUrl: string,
  options: {
    readonly database?: string;
    readonly role?: string;
    readonly config?: Omit<ClientConfig, "connectionString" | "options">;
  } = {},
): Promise<Client> {
  const client = new Client({
    ...options.config,
    connectionString: trustedConnectionString(databaseUrl, {
      ...(options.database !== undefined ? { database: options.database } : {}),
      ...(options.role !== undefined ? { role: options.role } : {}),
    }),
  });
  client.on("error", () => {});
  try {
    await client.connect();
    await assertTrustedSession(client);
    return client;
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
}
