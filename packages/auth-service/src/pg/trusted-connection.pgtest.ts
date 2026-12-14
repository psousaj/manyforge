/**
 * Real-PostgreSQL checks of the trusted-session helpers every privileged provisioning connection
 * goes through: the effective search path before any statement of ours, URL and environment option
 * precedence, the verified pin, and `createrole_self_grant`. Run with `bun run test:pg`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client, Pool } from "pg";
import {
  TRUSTED_SEARCH_PATH,
  UntrustedSessionError,
  acquireTrusted,
  assertTrustedSession,
  hardenAdminSession,
  openTrustedClient,
  trustedConnectionString,
} from "../trusted-connection";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

const pools: Pool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end().catch(() => {})));
});

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** An admin-like role whose own login defaults are not the trusted ones. */
async function configuredAdmin(settings: readonly string[]): Promise<string> {
  const password = randomBytes(16).toString("hex");
  const name = `mf_tadm_${randomBytes(4).toString("hex")}`;
  await withClient(SUPERUSER_URL as string, async (c) => {
    await c.query(`CREATE ROLE ${name} LOGIN CREATEDB CREATEROLE PASSWORD '${password}'; GRANT CONNECT ON DATABASE postgres TO ${name}`);
    for (const setting of settings) await c.query(`ALTER ROLE ${name} SET ${setting}`);
  });
  const url = new URL(ADMIN_URL as string);
  url.username = name;
  url.password = password;
  return url.toString();
}
/** The setting as the session reports it; a list is compared without regard to spacing (a startup option is reported verbatim). */
const shown = (client: Client, name: string) =>
  client
    .query<{ v: string }>(`SELECT pg_catalog.current_setting('${name}') AS v`)
    .then((r) => (name === "search_path" ? r.rows[0]?.v.split(",").map((item) => item.trim()).join(", ") : r.rows[0]?.v));

describe("effective search path of a privileged session", () => {
  test("is the trusted one before any statement of ours runs, whatever the role's own default is", async () => {
    const url = await configuredAdmin(["search_path = public, pg_temp, pg_catalog"]);
    // Control: a connection made the ordinary way inherits the role's default...
    await withClient(url, async (c) => expect(await shown(c, "search_path")).toBe("public, pg_temp, pg_catalog"));
    // ... the trusted startup option replaces it, observed as the very first statement.
    await withClient(trustedConnectionString(url), async (c) => expect(await shown(c, "search_path")).toBe(TRUSTED_SEARCH_PATH));
  });

  test("a search_path in the URL's own options loses to ours, and the rest of the URL's options are kept", async () => {
    const url = new URL(await configuredAdmin([]));
    url.searchParams.set("options", "-c search_path=public -c work_mem=3MB");
    await withClient(url.toString(), async (c) => expect(await shown(c, "search_path")).toBe("public")); // control
    await withClient(trustedConnectionString(url.toString()), async (c) => {
      expect(await shown(c, "search_path")).toBe(TRUSTED_SEARCH_PATH);
      expect(await shown(c, "work_mem")).toBe("3MB");
    });
  });

  test("PGOPTIONS in the environment cannot reach a connection made from a trusted string", async () => {
    const url = await configuredAdmin([]);
    const saved = process.env.PGOPTIONS;
    process.env.PGOPTIONS = "-c search_path=public";
    try {
      await withClient(url, async (c) => expect(await shown(c, "search_path")).toBe("public")); // control: the env is honoured
      await withClient(trustedConnectionString(url), async (c) => expect(await shown(c, "search_path")).toBe(TRUSTED_SEARCH_PATH));
    } finally {
      if (saved === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = saved;
    }
  });

  test("a SET ROLE option in the URL is kept (the preflight must still see session_user differ), with the pin after it", async () => {
    const base = await configuredAdmin([]);
    const name = new URL(base).username;
    await withClient(SUPERUSER_URL as string, async (c) => {
      await c.query(`CREATE ROLE ${name}_x NOLOGIN`);
      await c.query(`GRANT ${name}_x TO ${name}`);
    });
    const url = new URL(base);
    url.searchParams.set("options", `-c role=${name}_x`);
    await withClient(trustedConnectionString(url.toString()), async (c) => {
      const row = (await c.query("SELECT session_user::text AS s, current_user::text AS c")).rows[0];
      expect(row).toEqual({ s: name, c: `${name}_x` });
      expect(await shown(c, "search_path")).toBe(TRUSTED_SEARCH_PATH);
    });
  });

  test("the pooled path: every connection a pool hands out through acquireTrusted is pinned", async () => {
    const url = await configuredAdmin(["search_path = public"]);
    const pool = new Pool({ connectionString: trustedConnectionString(url), max: 2 });
    pools.push(pool);
    for (let i = 0; i < 4; i++) {
      const client = await acquireTrusted(pool, false);
      try {
        expect(await shown(client as unknown as Client, "search_path")).toBe(TRUSTED_SEARCH_PATH);
      } finally {
        client.release();
      }
    }
  });

  test("assertTrustedSession re-pins a session whose search path was changed, and openTrustedClient returns only pinned clients", async () => {
    const url = await configuredAdmin(["search_path = public"]);
    await withClient(url, async (c) => {
      expect(await shown(c, "search_path")).toBe("public");
      await assertTrustedSession(c);
      expect(await shown(c, "search_path")).toBe(TRUSTED_SEARCH_PATH);
    });
    const client = await openTrustedClient(url, { database: "postgres" });
    try {
      expect(await shown(client, "search_path")).toBe(TRUSTED_SEARCH_PATH);
    } finally {
      await client.end();
    }
  });

  test("a session that cannot be verified is refused, not used", async () => {
    const lying = { query: async () => ({ rows: [{ sp: "public" }] }) } as unknown as Pick<Client, "query">;
    await expect(assertTrustedSession(lying)).rejects.toBeInstanceOf(UntrustedSessionError);
  });
});

describe("createrole_self_grant on the admin session", () => {
  test("is overridden to empty, so a role the admin creates gives it no INHERIT and no SET", async () => {
    const url = await configuredAdmin(["createrole_self_grant = 'inherit,set'"]);
    const roleName = `mf_made_${randomBytes(4).toString("hex")}`;
    // Control: left alone, the operator's setting is what the session runs with, and the admin inherits what it creates.
    await withClient(url, async (c) => {
      expect(await shown(c, "createrole_self_grant")).toBe("inherit,set");
      await c.query(`CREATE ROLE ${roleName}_control NOLOGIN`);
      const row = (await c.query("SELECT inherit_option, set_option FROM pg_auth_members WHERE roleid = $1::regrole AND member = current_user::regrole", [`${roleName}_control`])).rows;
      expect(row).toContainEqual({ inherit_option: true, set_option: true });
    });
    const pool = new Pool({ connectionString: trustedConnectionString(url), max: 1 });
    pools.push(pool);
    const client = await acquireTrusted(pool, true);
    try {
      expect(await shown(client as unknown as Client, "createrole_self_grant")).toBe("");
      await client.query(`CREATE ROLE ${roleName} NOLOGIN`);
      const rows = (await client.query("SELECT inherit_option, set_option, admin_option FROM pg_auth_members WHERE roleid = $1::regrole AND member = current_user::regrole", [roleName])).rows;
      expect(rows.some((r) => r.inherit_option || r.set_option)).toBe(false);
      expect(rows.some((r) => r.admin_option)).toBe(true); // the creator keeps ADMIN OPTION, which is all it needs
    } finally {
      client.release();
    }
  });

  test("hardenAdminSession refuses a session where the override did not take effect", async () => {
    const lying = {
      query: async (sql: string) =>
        sql.includes("server_version_num") ? { rows: [{ v: 170000, g: "inherit" }] } : { rows: [{ g: "inherit" }] },
    } as unknown as Pick<Client, "query">;
    await expect(hardenAdminSession(lying)).rejects.toBeInstanceOf(UntrustedSessionError);
  });
});
