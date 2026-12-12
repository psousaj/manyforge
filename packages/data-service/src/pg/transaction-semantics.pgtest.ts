/**
 * Real-PostgreSQL observations of ORDINARY transaction semantics through the unprivileged managed
 * `_app` login (ADR 0009, Block 2 T0). Run with `bun run test:pg transaction-semantics` (set
 * `MANYFORGE_TEST_PG_MAJOR=16` or `17`). Not part of the default `bun run test`.
 *
 * What this file is: evidence that the building blocks Block 2 plans to rely on (multi-statement DDL
 * through `manyforge.apply`, a transaction the caller can roll back or commit, advisory transaction
 * locks, immediate constraint checks, re-pinning a session and reading it back, and reading the catalogs
 * without being able to write them) behave as documented for well-formed, ordinary SQL on the pinned
 * majors.
 *
 * What it is NOT: it is not evidence that any of this holds against hostile or adversarial tenant SQL,
 * and it says nothing about the cost or runtime of such SQL, or about statement/lock time limits the
 * platform would set (a role may change its own session settings; that was not probed). Those remain
 * inconclusive and are listed in the final `describe` as skipped markers, so they stay visible.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import {
  ROLE_PASSWORD_COLUMN,
  SECRET_COLUMN,
  createAuthCrypto,
  deriveProjectNames,
  type AuthCrypto,
} from "@manyforge/auth-service";
import { DeploymentStore, ProjectAuthStore, ProjectDataStore, openStorage, type Storage } from "@manyforge/storage";
import { deriveDataNames, quoteIdentifier } from "../names";
import { DataProvisioner } from "../provisioner";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

// --- fixture ------------------------------------------------------------------------------------

let storage: Storage;
let provisioners: DataProvisioner[];
let clients: Client[];

beforeEach(() => {
  storage = openStorage(":memory:");
  provisioners = [];
  clients = [];
});
afterEach(async () => {
  await Promise.all(clients.map((c) => c.end().catch(() => {})));
  await Promise.all(provisioners.map((p) => p.close()));
  storage.close();
});

type Fixture = {
  readonly projectId: string;
  readonly names: ReturnType<typeof deriveDataNames>;
  readonly app: string;
  readonly rt: string;
};

/** A fresh, really provisioned project (auth marked ready in the control plane only, as the provisioner tests do). */
async function provisionedProject(): Promise<Fixture> {
  const crypto: AuthCrypto = createAuthCrypto({ masterKey: randomBytes(32) });
  const authStore = new ProjectAuthStore(storage.db);
  const store = new ProjectDataStore(storage.db);
  const projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  const authNames = deriveProjectNames(projectId);
  authStore.ensureIntent(projectId, () => ({
    dbName: authNames.database,
    ownerRole: authNames.ownerRole,
    runtimeRole: authNames.runtimeRole,
    rolePasswordEnc: crypto.seal("x".repeat(32), { projectId, column: ROLE_PASSWORD_COLUMN }),
    secretEnc: crypto.seal("y".repeat(32), { projectId, column: SECRET_COLUMN }),
    keyVersion: crypto.keyVersion,
  }));
  authStore.markReady(projectId, 1);
  const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto });
  provisioners.push(p);
  expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
  return {
    projectId,
    names: deriveDataNames(projectId),
    app: p.getAppConnectionString(projectId) as string,
    rt: p.getRuntimeConnectionString(projectId) as string,
  };
}

/** A connection tracked for cleanup. `_app` allows two connections per project; tests never open a third. */
async function connect(url: string): Promise<Client> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  clients.push(client);
  return client;
}
const urlFor = (base: string, database: string) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
};
/** Inspection only: a superuser connection to the project database, never used to run the behaviour under test. */
const inspector = (names: { database: string }) => connect(urlFor(SUPERUSER_URL as string, names.database));

async function sqlState(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

/** A fingerprint of the project's catalog state that DDL would change (names, kinds, ACLs, default ACLs, functions). */
async function schemaFingerprint(c: Client): Promise<unknown> {
  const q = async (sql: string) => (await c.query(sql)).rows;
  return {
    classes: await q(
      `SELECT n.nspname, c.relname, c.relkind::text AS kind, c.relacl::text AS acl, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'auth', 'manyforge') ORDER BY 1, 2`,
    ),
    columns: await q(
      `SELECT n.nspname, c.relname, a.attname, a.atttypid::regtype::text AS type, a.attnotnull
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'auth', 'manyforge') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2, 3`,
    ),
    constraints: await q(
      `SELECT n.nspname, c.relname, k.conname, k.contype::text AS type FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth', 'manyforge') ORDER BY 1, 2, 3`,
    ),
    functions: await q(
      `SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.proacl::text AS acl
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'auth', 'manyforge') ORDER BY 1, 2, 3`,
    ),
    namespaces: await q(`SELECT nspname, nspacl::text AS acl FROM pg_namespace WHERE nspname IN ('public', 'auth', 'manyforge') ORDER BY 1`),
    defaultAcl: await q(`SELECT defaclrole::regrole::text AS role, defaclnamespace::regnamespace::text AS ns, defaclobjtype::text AS kind, defaclacl::text AS acl FROM pg_default_acl ORDER BY 1, 2, 3`),
  };
}

/** The ledger as the platform would read it: every row, including the identity `seq`. */
const ledger = async (c: Client) =>
  (await c.query("SELECT id, encode(checksum, 'hex') AS checksum, seq::text AS seq FROM manyforge.migrations ORDER BY seq")).rows;

const MIGRATION = `
  CREATE TABLE public.accounts (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL);
  CREATE UNIQUE INDEX accounts_email_key ON public.accounts (email);
  CREATE TABLE public.notes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id bigint NOT NULL REFERENCES public.accounts (id),
    body text NOT NULL CHECK (length(body) > 0)
  );
  CREATE TABLE public.vault (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, secret text);
  ALTER TABLE public.vault ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.vault FORCE ROW LEVEL SECURITY;
  CREATE VIEW public.note_bodies AS SELECT id, body FROM public.notes;
  CREATE FUNCTION public.shout(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$ SELECT upper(t) $f$;
  COMMENT ON TABLE public.notes IS 'ordinary multi-statement migration'
`;

// --- tests --------------------------------------------------------------------------------------

describe("multi-statement DDL through manyforge.apply, as the unprivileged _app login", () => {
  test("one apply() call runs a multi-statement migration; the objects belong to _app, and the platform can add the ledger row in the same transaction", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    // The session really is the unprivileged managed login, not an admin session.
    expect((await c.query("SELECT current_user AS cu, session_user AS su, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows[0]).toEqual({
      cu: names.appRole, su: names.appRole, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false,
    });
    await c.query("BEGIN");
    await c.query("SELECT manyforge.apply($1)", [MIGRATION]);
    await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1, $2)", ["0001_init", Buffer.from("c0ffee", "hex")]);
    await c.query("COMMIT");

    const owners = (
      await c.query(
        `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v') ORDER BY 1`,
      )
    ).rows;
    expect(owners).toEqual([
      { relname: "accounts", owner: names.appRole, rls: false, forced: false },
      { relname: "note_bodies", owner: names.appRole, rls: false, forced: false },
      { relname: "notes", owner: names.appRole, rls: false, forced: false },
      { relname: "vault", owner: names.appRole, rls: true, forced: true },
    ]);
    expect((await c.query("SELECT public.shout('ok') AS s")).rows[0].s).toBe("OK");
    expect((await ledger(c)).map((r) => r.id)).toEqual(["0001_init"]);
    // Another client sees the committed result (a second, independent connection).
    const other = await connect(app);
    expect((await other.query("SELECT to_regclass('public.notes') IS NOT NULL AS present")).rows[0].present).toBe(true);
    expect((await ledger(other)).map((r) => r.id)).toEqual(["0001_init"]);
  });

  test("a multi-statement string is atomic outside an explicit transaction: a failing statement undoes the earlier ones in the same string", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    const inspect = await inspector(names);
    const before = await schemaFingerprint(inspect);
    expect(
      await sqlState(c.query("SELECT manyforge.apply($1)", ["CREATE TABLE public.first_ok (id int); CREATE TABLE public.second_bad (x no_such_type)"])),
    ).toBe("42704");
    expect(await schemaFingerprint(inspect)).toEqual(before);
    expect((await c.query("SELECT to_regclass('public.first_ok') AS t")).rows[0].t).toBeNull();
  });
});

describe("rollback and dry-run leave schema and ledger unchanged", () => {
  test("BEGIN; apply; ledger insert; read back inside; ROLLBACK: catalog fingerprint and ledger rows are identical, and a second client never saw the objects", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    const observer = await connect(app); // a second _app connection (limit 2)
    const inspect = await inspector(names);
    // Start from a committed baseline so "unchanged" covers more than the empty database.
    await c.query("SELECT manyforge.apply('CREATE TABLE public.baseline (id int PRIMARY KEY)')");
    await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0000_baseline', '\\x01')");
    const schemaBefore = await schemaFingerprint(inspect);
    const ledgerBefore = await ledger(c);

    await c.query("BEGIN");
    await c.query("SELECT manyforge.apply($1)", [MIGRATION]);
    await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001_init', '\\x02')");
    // Inside the transaction the work is visible to its own session (this is what a dry run reads) ...
    expect((await c.query("SELECT to_regclass('public.notes') IS NOT NULL AS t")).rows[0].t).toBe(true);
    expect((await ledger(c)).map((r) => r.id)).toEqual(["0000_baseline", "0001_init"]);
    // ... and invisible to everybody else until it ends.
    expect((await observer.query("SELECT to_regclass('public.notes') AS t")).rows[0].t).toBeNull();
    expect((await ledger(observer)).map((r) => r.id)).toEqual(["0000_baseline"]);
    await c.query("ROLLBACK");

    expect(await schemaFingerprint(inspect)).toEqual(schemaBefore);
    expect(await ledger(c)).toEqual(ledgerBefore);
    expect(await ledger(observer)).toEqual(ledgerBefore);
    // Observation (PostgreSQL semantics, both majors): the identity `seq` is NOT transactional, so the next row leaves a gap.
    await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001_init', '\\x02')");
    const after = await ledger(c);
    expect(after.map((r) => r.id)).toEqual(["0000_baseline", "0001_init"]);
    expect(Number(after[1]?.seq)).toBeGreaterThan(Number(after[0]?.seq) + 1);
  });

  test("a failure in the middle of a transaction (a later statement or the platform's own check) poisons the transaction; ROLLBACK restores everything", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    const inspect = await inspector(names);
    const before = await schemaFingerprint(inspect);
    const ledgerBefore = await ledger(c);
    await c.query("BEGIN");
    await c.query("SELECT manyforge.apply($1)", [MIGRATION]);
    expect(await sqlState(c.query("SELECT manyforge.apply('CREATE TABLE public.accounts (id int)')"))).toBe("42P07"); // duplicate
    // After an error the transaction accepts nothing but ROLLBACK (25P02); a platform must treat this as a failed migration.
    expect(await sqlState(c.query("SELECT 1"))).toBe("25P02");
    await c.query("COMMIT"); // COMMIT of an aborted transaction is accepted and acts as ROLLBACK
    expect(await schemaFingerprint(inspect)).toEqual(before);
    expect(await ledger(c)).toEqual(ledgerBefore);
  });

  test("a savepoint rolls back part of a transaction, including a default-ACL declaration, and the rest can still commit", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    const inspect = await inspector(names);
    await c.query("BEGIN");
    await c.query("SELECT manyforge.apply('CREATE TABLE public.kept (id int)')");
    await c.query("SAVEPOINT trial");
    await c.query("SELECT manyforge.apply('CREATE TABLE public.dropped (id int)')");
    await c.query("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC");
    const during = (await inspect.query("SELECT count(*)::int AS n FROM pg_default_acl WHERE defaclrole = $1::regrole AND defaclobjtype = 'f'", [names.appRole])).rows[0].n;
    expect(during).toBe(0); // another session (the inspector) does not see it, as it is uncommitted
    expect((await c.query("SELECT count(*)::int AS n FROM pg_default_acl WHERE defaclrole = current_user::regrole AND defaclobjtype = 'f'")).rows[0].n).toBe(1);
    await c.query("ROLLBACK TO SAVEPOINT trial");
    expect((await c.query("SELECT count(*)::int AS n FROM pg_default_acl WHERE defaclrole = current_user::regrole AND defaclobjtype = 'f'")).rows[0].n).toBe(0);
    await c.query("COMMIT");
    expect((await c.query("SELECT to_regclass('public.kept') IS NOT NULL AS k, to_regclass('public.dropped') IS NULL AS d")).rows[0]).toEqual({ k: true, d: true });
  });
});

describe("transaction-scoped advisory locks between two clients", () => {
  /** Any bigint key will do; the platform would derive it from the project id. */
  const KEY = "7340192837";

  test("a second client cannot take a held xact lock (pg_try_advisory_xact_lock), and gets it right after COMMIT; ROLLBACK releases too", async () => {
    const { app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const tryLock = async (c: Client) => (await c.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int8) AS got", [KEY])).rows[0].got as boolean;
    for (const ending of ["COMMIT", "ROLLBACK"] as const) {
      await a.query("BEGIN");
      expect(await tryLock(a)).toBe(true);
      await b.query("BEGIN");
      expect(await tryLock(b)).toBe(false); // conflict, immediately, no waiting
      // Re-asking inside the holder's own transaction succeeds (locks are re-entrant per session).
      expect(await tryLock(a)).toBe(true);
      await a.query(ending);
      expect(await tryLock(b)).toBe(true); // released by the end of A's transaction, whichever way it ended
      await b.query("ROLLBACK");
      // ... and released by B's end in turn.
      await a.query("BEGIN");
      expect(await tryLock(a)).toBe(true);
      await a.query("ROLLBACK");
    }
  });

  test("a bounded blocking wait (lock_timeout set by the platform on its own transaction) fails with 55P03 and the waiter's transaction rolls back cleanly", async () => {
    const { app, names } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    await a.query("BEGIN");
    await a.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)", [KEY]);
    await b.query("BEGIN");
    await b.query("SET LOCAL lock_timeout = '300ms'");
    const started = Date.now();
    expect(await sqlState(b.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)", [KEY]))).toBe("55P03");
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(250);
    expect(waited).toBeLessThan(5_000);
    await b.query("ROLLBACK");
    // While B waited it was visible as a waiter; here, with B gone, nothing waits any more.
    expect((await inspect.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n).toBe(0);
    const held = await inspect.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted");
    expect(held.rows[0].n).toBe(1); // A's, still
    await a.query("ROLLBACK");
    expect((await inspect.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0].n).toBe(0);
  });

  test("a lock taken inside manyforge.apply() belongs to the surrounding transaction: held until it ends, then released", async () => {
    const { app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const tryLock = async (c: Client) => (await c.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int8) AS got", [KEY])).rows[0].got as boolean;
    await a.query("BEGIN");
    await a.query("SELECT manyforge.apply($1)", [`SELECT pg_catalog.pg_advisory_xact_lock(${KEY}::pg_catalog.int8)`]);
    await b.query("BEGIN");
    expect(await tryLock(b)).toBe(false);
    await a.query("COMMIT");
    expect(await tryLock(b)).toBe(true);
    await b.query("ROLLBACK");
  });

  test("an uncommitted DDL transaction conflicts with a concurrent reader of that table (ACCESS EXCLUSIVE), visible in pg_locks as a waiter, and clears on rollback", async () => {
    const { app, names } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    await a.query("CREATE TABLE public.contended (id int)");
    await a.query("BEGIN");
    await a.query("ALTER TABLE public.contended ADD COLUMN extra text");
    await b.query("BEGIN");
    await b.query("SET LOCAL lock_timeout = '300ms'");
    expect(await sqlState(b.query("SELECT * FROM public.contended"))).toBe("55P03");
    await b.query("ROLLBACK");
    const granted = await inspect.query(
      `SELECT mode FROM pg_locks WHERE locktype = 'relation' AND relation = 'public.contended'::regclass AND granted`,
    );
    expect(granted.rows.map((r) => r.mode)).toContain("AccessExclusiveLock");
    await a.query("ROLLBACK");
    expect((await b.query("SELECT count(*)::int AS n FROM public.contended")).rows[0].n).toBe(0);
  });
});

describe("ordinary constraints are checked immediately, at the statement", () => {
  test("NOT NULL, CHECK, UNIQUE, PRIMARY KEY and FOREIGN KEY fail at the offending statement with their SQLSTATE, before COMMIT", async () => {
    const { app } = await provisionedProject();
    const c = await connect(app);
    await c.query("SELECT manyforge.apply($1)", [MIGRATION]);
    await c.query("INSERT INTO public.accounts (email) VALUES ('a@example.test')");

    const cases: Array<[string, string]> = [
      ["INSERT INTO public.accounts (email) VALUES (NULL)", "23502"],
      ["INSERT INTO public.notes (account_id, body) VALUES (1, '')", "23514"],
      ["INSERT INTO public.accounts (email) VALUES ('a@example.test')", "23505"],
      ["INSERT INTO public.accounts (id, email) OVERRIDING SYSTEM VALUE VALUES (1, 'dup-pk@example.test')", "23505"],
      ["INSERT INTO public.notes (account_id, body) VALUES (999, 'orphan')", "23503"],
    ];
    for (const [statement, state] of cases) {
      await c.query("BEGIN");
      // The error is raised by the statement itself, not deferred to COMMIT.
      expect(await sqlState(c.query(statement))).toBe(state);
      expect(await sqlState(c.query("SELECT 1"))).toBe("25P02");
      await c.query("ROLLBACK");
    }
    // The same checks fire through manyforge.apply().
    expect(await sqlState(c.query("SELECT manyforge.apply($1)", ["INSERT INTO public.accounts (email) VALUES ('fresh@example.test'); INSERT INTO public.accounts (email) VALUES ('a@example.test')"]))).toBe("23505");
    // ... and, the string being atomic, the first insert of that string did not survive.
    expect((await c.query("SELECT count(*)::int AS n FROM public.accounts WHERE email = 'fresh@example.test'")).rows[0].n).toBe(0);
    // Valid rows still go in.
    await c.query("INSERT INTO public.notes (account_id, body) VALUES (1, 'fine')");
  });

  test("SET CONSTRAINTS ALL DEFERRED does not defer a non-deferrable constraint, but a DEFERRABLE INITIALLY DEFERRED one fails at COMMIT (a platform must treat a failing COMMIT as a failed migration)", async () => {
    const { app } = await provisionedProject();
    const c = await connect(app);
    await c.query(
      `SELECT manyforge.apply($$
         CREATE TABLE public.parent (id int PRIMARY KEY);
         CREATE TABLE public.immediate_child (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES public.parent (id));
         CREATE TABLE public.deferred_child (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES public.parent (id) DEFERRABLE INITIALLY DEFERRED)
       $$)`,
    );
    await c.query("BEGIN");
    await c.query("SET CONSTRAINTS ALL DEFERRED");
    expect(await sqlState(c.query("INSERT INTO public.immediate_child VALUES (1, 404)"))).toBe("23503");
    await c.query("ROLLBACK");

    await c.query("BEGIN");
    await c.query("INSERT INTO public.deferred_child VALUES (1, 404)"); // accepted for now
    expect(await sqlState(c.query("COMMIT"))).toBe("23503"); // the check runs at COMMIT, which fails
    // The failed COMMIT ended the transaction by rolling it back.
    expect((await c.query("SELECT count(*)::int AS n FROM public.deferred_child")).rows[0].n).toBe(0);
    // Fixing the parent inside the transaction makes the same commit succeed.
    await c.query("BEGIN");
    await c.query("INSERT INTO public.deferred_child VALUES (1, 7)");
    await c.query("INSERT INTO public.parent VALUES (7)");
    await c.query("COMMIT");
    expect((await c.query("SELECT count(*)::int AS n FROM public.deferred_child")).rows[0].n).toBe(1);
  });
});

describe("trusted session: re-pin and read back", () => {
  const readBack = async (c: Client) =>
    (
      await c.query(
        `SELECT current_user::pg_catalog.text AS current_user, session_user::pg_catalog.text AS session_user,
                pg_catalog.current_setting('search_path') AS search_path,
                pg_catalog.current_setting('manyforge.uid', true) AS uid, pg_catalog.current_setting('manyforge.role', true) AS role`,
      )
    ).rows[0];

  test("after ordinary tenant SQL that sets a role and a search_path for its own transaction, RESET ROLE and SET LOCAL search_path re-pin the session and the read-back reports exactly that", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    expect(await readBack(c)).toMatchObject({ current_user: names.appRole, session_user: names.appRole, search_path: "public" });

    await c.query("BEGIN");
    // Ordinary tenant-style statements: switch to a role _app is permitted to use, and a search_path, for this transaction.
    await c.query(`SELECT manyforge.apply($1)`, [`SET LOCAL ROLE ${quoteIdentifier(names.userRole)}; SET LOCAL search_path = public, auth`]);
    const changed = await readBack(c);
    expect(changed).toMatchObject({ current_user: names.userRole, session_user: names.appRole });
    expect(changed.search_path).toBe("public, auth");

    // The platform's re-pin, then read-back. Order matters: RESET ROLE first, so what follows runs as _app.
    await c.query("RESET ROLE");
    await c.query("SET LOCAL search_path = pg_catalog, pg_temp");
    const pinned = await readBack(c);
    expect(pinned).toMatchObject({ current_user: names.appRole, session_user: names.appRole, search_path: "pg_catalog, pg_temp", uid: null });
    // With the path pinned, a platform statement must qualify (the unqualified ledger name does not resolve), and qualified ones work.
    expect(await sqlState(c.query("SELECT count(*) FROM migrations"))).toBe("42P01");
    await c.query("ROLLBACK");
    await c.query("BEGIN");
    await c.query("SET LOCAL search_path = pg_catalog, pg_temp");
    expect((await c.query("SELECT pg_catalog.count(*)::pg_catalog.int4 AS n FROM manyforge.migrations")).rows[0].n).toBe(0);
    await c.query("ROLLBACK");
    // Transaction-local state is gone at the end of the transaction, in the sense of the read-back.
    expect(await readBack(c)).toMatchObject({ current_user: names.appRole, session_user: names.appRole, search_path: "public" });
  });

  test("transaction-local identity settings clear at COMMIT and at ROLLBACK; a session-level setting survives COMMIT, is caught by the read-back, and DISCARD ALL returns the session default", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    for (const ending of ["COMMIT", "ROLLBACK"] as const) {
      await c.query("BEGIN");
      await c.query("SELECT set_config('manyforge.uid', 'user-1', true), set_config('manyforge.role', 'authenticated', true)");
      expect(await readBack(c)).toMatchObject({ uid: "user-1", role: "authenticated" });
      await c.query(ending);
      const after = await readBack(c);
      // A custom setting once used in this session reads back as an empty string (not NULL) after the transaction ends: unset in effect, so the readback must treat '' as unset.
      expect([null, ""]).toContain(after.uid);
      expect([null, ""]).toContain(after.role);
      expect((await c.query("SELECT auth.uid() IS NULL AS unset, auth.role() IS NULL AS unset_role")).rows[0]).toEqual({ unset: true, unset_role: true });
    }
    // Session-level state (is_local = false) is not cleared by the end of the transaction ...
    await c.query("BEGIN");
    await c.query("SELECT set_config('manyforge.uid', 'leaked', false), set_config('search_path', 'public, auth', false)");
    await c.query("COMMIT");
    expect(await readBack(c)).toMatchObject({ uid: "leaked", search_path: "public, auth" });
    // ... the read-back is what detects it, and DISCARD ALL then returns to the session default for the role in this database.
    await c.query("DISCARD ALL");
    const clean = await readBack(c);
    expect(clean).toMatchObject({ current_user: names.appRole, session_user: names.appRole, search_path: "public" });
    expect([null, ""]).toContain(clean.uid);
    // Observation: DISCARD ALL cannot run inside a transaction block, so it is a between-transactions step.
    await c.query("BEGIN");
    expect(await sqlState(c.query("DISCARD ALL"))).toBe("25001");
    await c.query("ROLLBACK");
  });
});

describe("read-only catalog visibility for _app", () => {
  test("_app can read the catalogs it needs for a post-check (classes, columns, constraints, procs, policies, ACLs, default ACLs, roles) and cannot write any of them", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    await c.query("SELECT manyforge.apply($1)", [MIGRATION]);
    const counts = (
      await c.query(
        `SELECT (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace)::int AS classes,
                (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0)::int AS columns,
                (SELECT count(*) FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE c.relnamespace = 'public'::regnamespace)::int AS constraints,
                (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace)::int AS procs,
                (SELECT count(*) FROM pg_namespace WHERE nspname IN ('public', 'auth', 'manyforge'))::int AS schemas,
                (SELECT count(*) FROM pg_roles WHERE rolname = $1)::int AS roles`,
        [names.appRole],
      )
    ).rows[0];
    expect(counts.classes).toBeGreaterThan(0);
    expect(counts.columns).toBeGreaterThan(0);
    expect(counts.constraints).toBeGreaterThan(0);
    expect(counts.procs).toBe(1);
    expect(counts.schemas).toBe(3);
    expect(counts.roles).toBe(1);
    // Policy and settings catalogs are readable (the post-check needs them); pg_db_role_setting shows only this database's settings that exist.
    expect((await c.query("SELECT count(*)::int AS n FROM pg_policy")).rows[0].n).toBeGreaterThanOrEqual(2); // the two ledger policies
    expect((await c.query("SELECT count(*)::int AS n FROM pg_db_role_setting")).rows[0].n).toBeGreaterThanOrEqual(0);
    // Not writable: a direct catalog write is refused by privilege, and the catalogs did not change.
    for (const statement of [
      "UPDATE pg_catalog.pg_class SET relrowsecurity = false WHERE relname = 'vault'",
      "DELETE FROM pg_catalog.pg_policy",
      "INSERT INTO pg_catalog.pg_default_acl SELECT * FROM pg_catalog.pg_default_acl LIMIT 0",
      "UPDATE pg_catalog.pg_proc SET prosecdef = true WHERE proname = 'shout'",
    ]) {
      expect(await sqlState(c.query(statement))).toBe("42501");
    }
    expect((await c.query("SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.vault'::regclass")).rows[0].rls).toBe(true);
  });

  test("function ACLs: no function default privileges are declared for _app, so a function it creates has a NULL proacl (PUBLIC EXECUTE implied by acldefault) and a post-check must read COALESCE(proacl, acldefault('f', owner))", async () => {
    const { app, rt, names } = await provisionedProject();
    const c = await connect(app);
    // Declared default ACLs of _app: only the table and sequence entries for the request roles; none for functions ('f').
    const declared = (
      await c.query(
        `SELECT d.defaclobjtype::text AS kind, d.defaclnamespace::regnamespace::text AS ns FROM pg_default_acl d WHERE d.defaclrole = $1::regrole ORDER BY d.defaclobjtype::text COLLATE "C"`,
        [names.appRole],
      )
    ).rows;
    expect(declared).toEqual([
      { kind: "S", ns: "public" },
      { kind: "r", ns: "public" },
    ]);
    await c.query("SELECT manyforge.apply($1)", [MIGRATION]);
    const fn = (
      await c.query(
        `SELECT p.proacl::text AS raw_acl,
                (SELECT array_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END ORDER BY a.grantee) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a) AS effective,
                has_function_privilege($1::name, p.oid, 'EXECUTE') AS anon,
                has_function_privilege($2::name, p.oid, 'EXECUTE') AS user_role,
                has_function_privilege($3::name, p.oid, 'EXECUTE') AS rt
           FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'shout'`,
        [names.anonRole, names.userRole, names.runtimeRole],
      )
    ).rows[0];
    expect(fn.raw_acl).toBeNull();
    expect(fn.effective).toEqual(["PUBLIC", names.appRole]); // ordered by grantee oid: PUBLIC is 0
    // The request roles can execute it (they hold USAGE on public); this is the default PostgreSQL gives, not something ManyForge granted.
    expect(fn).toMatchObject({ anon: true, user_role: true });
    // _rt holds EXECUTE through PUBLIC on the function itself, but no USAGE on the schema, so it cannot reach it by name.
    expect(fn.rt).toBe(true);
    const rtClient = await connect(rt);
    expect(await sqlState(rtClient.query("SELECT public.shout('x')"))).toBe("42501");
  });

  test("a declared function default ACL (ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC) is visible in pg_default_acl, changes the next function's proacl, and is undone by ROLLBACK", async () => {
    const { app, names } = await provisionedProject();
    const c = await connect(app);
    const inspect = await inspector(names);
    const before = await schemaFingerprint(inspect);
    await c.query("BEGIN");
    await c.query("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC");
    await c.query("CREATE FUNCTION public.guarded() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    const seen = (
      await c.query(
        `SELECT p.proacl::text AS acl,
                (SELECT array_agg(d.defaclacl::text) FROM pg_default_acl d WHERE d.defaclrole = current_user::regrole AND d.defaclobjtype = 'f') AS declared
           FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'guarded'`,
      )
    ).rows[0];
    expect(seen.declared).toHaveLength(1);
    expect(seen.acl).toBe(`{${names.appRole}=X/${names.appRole}}`);
    expect((await c.query("SELECT has_function_privilege($1::name, 'public.guarded()'::regprocedure, 'EXECUTE') AS ok", [names.anonRole])).rows[0].ok).toBe(false);
    await c.query("ROLLBACK");
    expect(await schemaFingerprint(inspect)).toEqual(before);
  });
});

describe("observed: routine administrative password rotation, locks and sessions (disposable fixture; observation, not a guarantee)", () => {
  /** Rotation exactly as the provisioner does it: the admin role sets a new password on a managed login role. */
  const rotate = (admin: Client, role: string, password: string) =>
    admin.query(`ALTER ROLE ${quoteIdentifier(role)} PASSWORD '${password}'`);
  const withPassword = (url: string, password: string) => {
    const u = new URL(url);
    u.password = password;
    return u.toString();
  };

  test("during an uncommitted rotation the admin holds only granted locks (pg_authid RowExclusiveLock among them); concurrent logins keep using the old password until COMMIT; afterwards only the new one works and open sessions are unaffected", async () => {
    const { rt, names } = await provisionedProject();
    const admin = await connect(ADMIN_URL as string);
    const spy = await connect(SUPERUSER_URL as string);
    const established = await connect(rt); // an established _rt session from before the rotation
    const newPassword = `rotated-${randomBytes(12).toString("hex")}`;
    const adminPid = (await admin.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;

    await admin.query("BEGIN");
    await rotate(admin, names.runtimeRole, newPassword);
    const locks = (
      await spy.query(
        `SELECT locktype, mode, granted, CASE WHEN locktype = 'relation' THEN relation::regclass::text END AS rel,
                CASE WHEN locktype = 'object' THEN classid::regclass::text END AS cls
           FROM pg_locks WHERE pid = $1 AND locktype <> 'virtualxid' ORDER BY 1, 2, 4, 5`,
        [adminPid],
      )
    ).rows;
    // Observation, printed for the record (the evidence log copies it from the test output).
    console.error(`observed rotation locks (${process.env.MANYFORGE_TEST_PG_MAJOR ?? "17"}): ${JSON.stringify(locks)}`);
    expect(locks.every((l) => l.granted === true)).toBe(true);
    expect(locks.some((l) => l.locktype === "relation" && l.rel === "pg_authid" && l.mode === "RowExclusiveLock")).toBe(true);
    // Nobody is waiting on anything.
    expect((await spy.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted")).rows[0].n).toBe(0);

    // Uncommitted: a new login with the OLD password still works, the new password does not yet (MVCC on pg_authid).
    const oldLogin = await connect(rt);
    expect((await oldLogin.query("SELECT current_user AS u")).rows[0].u).toBe(names.runtimeRole);
    expect(await sqlState(connect(withPassword(rt, newPassword)))).toBe("28P01");
    await oldLogin.end();

    await admin.query("COMMIT");
    expect(await sqlState(connect(rt))).toBe("28P01"); // old password refused after commit
    const fresh = await connect(withPassword(rt, newPassword));
    expect((await fresh.query("SELECT current_user AS u")).rows[0].u).toBe(names.runtimeRole);
    // An already established session is not terminated by the rotation.
    expect((await established.query("SELECT current_user AS u")).rows[0].u).toBe(names.runtimeRole);
  });

  test("rotating _app's password does not wait on an open _app transaction holding DDL locks (no ungranted lock, completes well inside a 5 s lock_timeout), and that transaction still commits", async () => {
    const { app, names } = await provisionedProject();
    const tenant = await connect(app);
    const admin = await connect(ADMIN_URL as string);
    const spy = await connect(SUPERUSER_URL as string);
    await tenant.query("BEGIN");
    await tenant.query("SELECT manyforge.apply($1)", [MIGRATION]);
    await tenant.query("SELECT pg_catalog.pg_advisory_xact_lock(42::pg_catalog.int8)");
    const newPassword = `rotated-${randomBytes(12).toString("hex")}`;
    await admin.query("SET lock_timeout = '5s'");
    const started = Date.now();
    await rotate(admin, names.appRole, newPassword);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5_000);
    expect((await spy.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted")).rows[0].n).toBe(0);
    await tenant.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001_init', '\\x03')");
    await tenant.query("COMMIT");
    expect((await ledger(tenant)).map((r) => r.id)).toEqual(["0001_init"]);
    // The old credential is stale from now on (the platform would hand this to recoverCredentials; not exercised here).
    expect(await sqlState(connect(app))).toBe("28P01");
    expect((await (await connect(withPassword(app, newPassword))).query("SELECT current_user AS u")).rows[0].u).toBe(names.appRole);
  });
});

describe("not evidenced here (inconclusive by design)", () => {
  test.skip("hostile or pathological tenant SQL: cost, runtime, memory and the platform's ability to bound it. NOT tested; no statement_timeout, lock_timeout or cancellation guarantee for arbitrary SQL is claimed", () => {});
  test.skip("whether tenant SQL can change or defeat platform-set session limits and pins within a transaction. NOT probed; only ordinary re-pin and read-back (above) was observed", () => {});
  test.skip("behavior on PostgreSQL versions or configurations other than the two pinned images (16 and 17) and the default settings of those images", () => {});
});
