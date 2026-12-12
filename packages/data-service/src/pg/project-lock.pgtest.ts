/**
 * Real-PostgreSQL tests of the project's transaction-scoped advisory lock (ADR 0009, Block 2,
 * requirement 2) and of its use inside the provisioner's in-database transactions. Run with
 * `bun run test:pg project-lock` (set `MANYFORGE_TEST_PG_MAJOR=16` or `17`). Not part of the default
 * `bun run test`.
 *
 * Contenders are independent sessions: separate `pg` clients, i.e. separate backends, logging in as the
 * managed `_app` role exactly as the migration runner will. The superuser connection is used only to
 * inspect `pg_locks` and to terminate a backend.
 *
 * What this does NOT show: that a migration runner holds the lock around a real migration (there is no
 * runner yet; "migrations" below are ordinary DDL through `manyforge.apply` in a test-owned
 * transaction), the lock under hostile tenant SQL, or behaviour while PostgreSQL is unavailable beyond
 * one terminated backend.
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
import { deriveDataNames } from "../names";
import { acquireProjectTransactionLock, projectLockKey } from "../project-lock";
import { DataProvisioner, type DataProvisionerOptions } from "../provisioner";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

let storage: Storage;
let store: ProjectDataStore;
let authStore: ProjectAuthStore;
let crypto: AuthCrypto;
let provisioners: DataProvisioner[];
let clients: Client[];

beforeEach(() => {
  storage = openStorage(":memory:");
  store = new ProjectDataStore(storage.db);
  authStore = new ProjectAuthStore(storage.db);
  crypto = createAuthCrypto({ masterKey: randomBytes(32) });
  provisioners = [];
  clients = [];
});
afterEach(async () => {
  await Promise.all(clients.map((c) => c.end().catch(() => {})));
  await Promise.all(provisioners.map((p) => p.close()));
  storage.close();
});

function provisioner(
  extra: Pick<DataProvisionerOptions, "schemaVersion" | "lockWaitMs" | "recoveryCooldownMs"> = {},
  databaseUrl: string = ADMIN_URL as string,
): DataProvisioner {
  const p = new DataProvisioner({ config: { databaseUrl }, store, authStore, crypto, ...extra });
  provisioners.push(p);
  return p;
}

type Fixture = {
  readonly projectId: string;
  readonly names: ReturnType<typeof deriveDataNames>;
  readonly app: string;
};

/** A fresh, really provisioned project (auth marked ready in the control plane only, as the other data tests do). */
async function provisionedProject(): Promise<Fixture> {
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
  const p = provisioner();
  expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
  return { projectId, names: deriveDataNames(projectId), app: p.getAppConnectionString(projectId) as string };
}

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
/** The admin URL with the login's default transaction isolation set to REPEATABLE READ, as an operator could via URL options. */
function repeatableReadDefaultUrl(): string {
  const url = new URL(ADMIN_URL as string);
  url.searchParams.set("options", "-c default_transaction_isolation=repeatable\\ read");
  return url.toString();
}
const inspector = (names: { database: string }) => connect(urlFor(SUPERUSER_URL as string, names.database));

/** Advisory locks in the inspected database, as (granted, objsubid) pairs for the project's two-int4 key. */
async function projectLockRows(inspect: Client, projectId: string): Promise<Array<{ granted: boolean; subid: number }>> {
  const { namespace, key } = projectLockKey(projectId);
  const { rows } = await inspect.query(
    `SELECT granted, objsubid::int AS subid FROM pg_locks
      WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid::int8 = $1::int8 AND objid::int8 = $2::int8`,
    [namespace >>> 0, key >>> 0],
  );
  return rows;
}
const anyAdvisory = async (inspect: Client) =>
  (await inspect.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0].n as number;

/** The transaction the helper requires: top level, READ COMMITTED named explicitly (a plain BEGIN would take the session default). */
const BEGIN_RC = "BEGIN ISOLATION LEVEL READ COMMITTED";
/** One caller-owned transaction on `c`: BEGIN, then the lock. */
async function begin(c: Client, projectId: string, options?: Parameters<typeof acquireProjectTransactionLock>[2]) {
  await c.query(BEGIN_RC);
  return acquireProjectTransactionLock(c, projectId, options);
}
/**
 * Test-only: delays the second `BEGIN ISOLATION LEVEL READ COMMITTED` issued on a client connected to `database` (the
 * provisioner's default-privileges stage) until `release()`, and resolves `reached` when it is about to be sent. The
 * code under test is real; only the timing of one statement is controlled. `restore()` removes the interposer.
 */
function pauseSecondStage(database: string): { reached: Promise<void>; release: () => void; restore: () => void } {
  const prototype = Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = prototype.query;
  let seen = 0;
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve) => (open = resolve));
  prototype.query = function (this: { database?: string }, ...args: unknown[]) {
    if (this.database === database && args[0] === BEGIN_RC && ++seen === 2) {
      reach();
      return gate.then(() => original.apply(this, args));
    }
    return original.apply(this, args);
  };
  return { reached, release: open, restore: () => void (prototype.query = original) };
}
const MIGRATION_1 = "CREATE TABLE public.lock_one (id int)";
const MIGRATION_2 = "CREATE TABLE public.lock_two (id int)";

describe("contention between independent sessions on one project database", () => {
  test("a second session is refused (bounded, fixed code) while the first holds the lock; the refused transaction stays healthy", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);

    expect(await begin(a, projectId)).toEqual({ ok: true });
    expect(await projectLockRows(inspect, projectId)).toEqual([{ granted: true, subid: 2 }]);

    await b.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(b, projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
    const started = Date.now();
    expect(await acquireProjectTransactionLock(b, projectId, { waitMs: 400, pollMs: 25 })).toEqual({ ok: false, code: "project_lock_busy" });
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(350);
    expect(waited).toBeLessThan(5_000);
    // Polling: B is never a queued waiter, and its transaction is not aborted nor carries a lock_timeout.
    expect(await projectLockRows(inspect, projectId)).toEqual([{ granted: true, subid: 2 }]);
    expect((await b.query("SELECT current_setting('lock_timeout') AS t")).rows[0].t).toBe("0");
    expect((await b.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    await b.query("ROLLBACK");
    await a.query("ROLLBACK");
  });

  test("the lock is released by COMMIT and by ROLLBACK, and a waiter already polling gets it", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);

    for (const ending of ["COMMIT", "ROLLBACK"] as const) {
      expect(await begin(a, projectId)).toEqual({ ok: true });
      await b.query(BEGIN_RC);
      const waiting = acquireProjectTransactionLock(b, projectId, { waitMs: 10_000, pollMs: 20 });
      await Bun.sleep(150);
      // Still held: not released by time, not granted to the waiter.
      expect(await projectLockRows(inspect, projectId)).toHaveLength(1);
      await a.query(ending);
      expect(await waiting).toEqual({ ok: true });
      await b.query("ROLLBACK");
      expect(await anyAdvisory(inspect)).toBe(0);
    }
  });

  test("two different migrations on the same project contend on the same key; the second sees the first's committed result", async () => {
    const { projectId, names, app } = await provisionedProject();
    const first = await connect(app);
    const second = await connect(app);
    const inspect = await inspector(names);

    expect(await begin(first, projectId)).toEqual({ ok: true });
    await first.query("SELECT manyforge.apply($1)", [MIGRATION_1]);
    await first.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1, $2)", ["0001_one", Buffer.from("01", "hex")]);

    await second.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(second, projectId, { waitMs: 200, pollMs: 20 })).toEqual({ ok: false, code: "project_lock_busy" });
    await second.query("ROLLBACK");
    // Nothing of the second migration ran.
    expect((await inspect.query("SELECT to_regclass('public.lock_two') IS NULL AS absent")).rows[0].absent).toBe(true);

    await first.query("COMMIT");
    expect(await begin(second, projectId, { waitMs: 0 })).toEqual({ ok: true });
    expect((await second.query("SELECT id FROM manyforge.migrations ORDER BY seq")).rows.map((r) => r.id)).toEqual(["0001_one"]);
    await second.query("SELECT manyforge.apply($1)", [MIGRATION_2]);
    await second.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1, $2)", ["0002_two", Buffer.from("02", "hex")]);
    await second.query("COMMIT");
    expect((await inspect.query("SELECT id FROM manyforge.migrations ORDER BY seq")).rows.map((r) => r.id)).toEqual(["0001_one", "0002_two"]);
  });

  test("a failing statement aborts the transaction: the lock goes with it at once (the transaction is dead and can only roll back), nothing of it survives, the next migration proceeds", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);

    expect(await begin(a, projectId)).toEqual({ ok: true });
    await a.query("SELECT manyforge.apply($1)", [MIGRATION_1]);
    await expect(a.query("SELECT manyforge.apply($1)", ["SELECT 1/0"])).rejects.toMatchObject({ code: "22012" });
    // PostgreSQL releases the transaction's locks when it aborts, not when ROLLBACK is later issued. The aborted
    // transaction can run nothing more (25P02), so no work is ever done outside the lock.
    expect(await anyAdvisory(inspect)).toBe(0);
    await expect(a.query("SELECT 1")).rejects.toMatchObject({ code: "25P02" });
    expect(await begin(b, projectId, { waitMs: 0 })).toEqual({ ok: true });
    // A COMMIT of the aborted transaction is a rollback (command tag ROLLBACK): nothing is committed.
    const ended = await a.query("COMMIT");
    expect(ended.command).toBe("ROLLBACK");
    expect((await inspect.query("SELECT to_regclass('public.lock_one') IS NULL AS absent")).rows[0].absent).toBe(true);
    await b.query("ROLLBACK");
    expect(await anyAdvisory(inspect)).toBe(0);
  });

  test("an explicit ROLLBACK of a healthy migration transaction frees the lock and leaves nothing behind", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    expect(await begin(a, projectId)).toEqual({ ok: true });
    await a.query("SELECT manyforge.apply($1)", [MIGRATION_1]);
    await b.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(b, projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
    await b.query("ROLLBACK");
    await a.query("ROLLBACK");
    expect(await anyAdvisory(inspect)).toBe(0);
    expect((await inspect.query("SELECT to_regclass('public.lock_one') IS NULL AS absent")).rows[0].absent).toBe(true);
    expect(await begin(b, projectId, { waitMs: 0 })).toEqual({ ok: true });
    await b.query("ROLLBACK");
  });

  test("READ COMMITTED: what the previous holder committed is visible to the waiter's statements right after it acquires", async () => {
    const { projectId, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    await a.query("CREATE TABLE public.handoff (v int)");

    expect(await begin(a, projectId)).toEqual({ ok: true });
    await b.query(BEGIN_RC); // begun while A holds the lock and has not yet written
    const waiting = acquireProjectTransactionLock(b, projectId, { waitMs: 10_000, pollMs: 20 });
    await a.query("INSERT INTO public.handoff VALUES (1)");
    await Bun.sleep(100);
    await a.query("COMMIT");
    expect(await waiting).toEqual({ ok: true });
    expect((await b.query("SELECT count(*)::int AS n FROM public.handoff")).rows[0].n).toBe(1);
    await b.query("ROLLBACK");
  });

  test("a session whose default isolation is REPEATABLE READ: a plain BEGIN is refused without taking the lock; naming READ COMMITTED works on the same session", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    await a.query("SET default_transaction_isolation = 'repeatable read'");

    await a.query("BEGIN");
    expect((await a.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe("repeatable read");
    expect(await acquireProjectTransactionLock(a, projectId, { waitMs: 5_000 })).toEqual({ ok: false, code: "project_lock_failed" });
    expect(await anyAdvisory(inspect)).toBe(0); // never taken
    expect((await a.query("SELECT 1 AS ok")).rows[0].ok).toBe(1); // and the transaction is not aborted
    await a.query("ROLLBACK");

    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      await a.query(`BEGIN ISOLATION LEVEL ${level}`);
      expect(await acquireProjectTransactionLock(a, projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_failed" });
      expect(await anyAdvisory(inspect)).toBe(0);
      await a.query("ROLLBACK");
    }

    expect(await begin(a, projectId)).toEqual({ ok: true }); // BEGIN ISOLATION LEVEL READ COMMITTED
    await b.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(b, projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
    await b.query("ROLLBACK");
    await a.query("ROLLBACK");
  });

  test("a dropped connection (terminated backend) releases the lock; the waiter then gets it", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);

    expect(await begin(a, projectId)).toEqual({ ok: true });
    const pid = (await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    await b.query(BEGIN_RC);
    const waiting = acquireProjectTransactionLock(b, projectId, { waitMs: 10_000, pollMs: 20 });
    await Bun.sleep(100);
    await inspect.query("SELECT pg_terminate_backend($1)", [pid]);
    expect(await waiting).toEqual({ ok: true });
    await b.query("ROLLBACK");
    expect(await anyAdvisory(inspect)).toBe(0);
  });
});

describe("non-contention", () => {
  test("another project's database is unaffected", async () => {
    const one = await provisionedProject();
    const two = await provisionedProject();
    const a = await connect(one.app);
    const b = await connect(two.app);
    expect(await begin(a, one.projectId)).toEqual({ ok: true });
    expect(await begin(b, two.projectId, { waitMs: 0 })).toEqual({ ok: true });
    // The same key, in two databases: advisory locks are per database.
    await a.query("ROLLBACK");
    await b.query("ROLLBACK");
  });

  test("a different key space never conflicts: the same numbers as one int8, a tenant's own int8 or int4 keys, the maintenance-database lock", async () => {
    const { projectId, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const { namespace, key } = projectLockKey(projectId);
    const asInt8 = ((BigInt(namespace) << 32n) | BigInt(key >>> 0)).toString();

    // A holds the project lock; B takes other locks that must not conflict with it.
    expect(await begin(a, projectId)).toEqual({ ok: true });
    await b.query(BEGIN_RC);
    expect((await b.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int8) AS got", [asInt8])).rows[0].got).toBe(true);
    expect((await b.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4) AS got", [namespace + 1, key])).rows[0].got).toBe(true);
    expect((await b.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4) AS got", [namespace, key ^ 1])).rows[0].got).toBe(true);
    await b.query("ROLLBACK");
    await a.query("ROLLBACK");

    // The provisioner's maintenance-database session lock (manyforge-data:<id>) is independent in both directions.
    const maintenance = await connect(ADMIN_URL as string);
    await maintenance.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8))", [`manyforge-data:${projectId}`]);
    expect(await begin(a, projectId, { waitMs: 0 })).toEqual({ ok: true });
    await a.query("ROLLBACK");
    await maintenance.query("SELECT pg_catalog.pg_advisory_unlock_all()");
  });

  test("holding the lock does not block ordinary reads, writes or DDL by other sessions", async () => {
    const { projectId, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    expect(await begin(a, projectId)).toEqual({ ok: true });
    await b.query("CREATE TABLE public.unrelated (id int)");
    await b.query("INSERT INTO public.unrelated VALUES (1)");
    expect((await b.query("SELECT count(*)::int AS n FROM public.unrelated")).rows[0].n).toBe(1);
    await a.query("ROLLBACK");
  });
});

describe("explicit guarantees and their limits", () => {
  test("re-entrant in one transaction without a refcount: one transaction end releases it", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    expect(await begin(a, projectId)).toEqual({ ok: true });
    expect(await acquireProjectTransactionLock(a, projectId, { waitMs: 0 })).toEqual({ ok: true });
    expect(await acquireProjectTransactionLock(a, projectId, { waitMs: 0 })).toEqual({ ok: true });
    await a.query("COMMIT");
    expect(await anyAdvisory(inspect)).toBe(0);
    expect(await begin(b, projectId, { waitMs: 0 })).toEqual({ ok: true });
    await b.query("ROLLBACK");
  });

  test("outside a transaction block it reports failure, and leaves no lock behind (it is never a silent success)", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const inspect = await inspector(names);
    expect(await acquireProjectTransactionLock(a, projectId)).toEqual({ ok: false, code: "project_lock_failed" });
    expect(await anyAdvisory(inspect)).toBe(0);
    // And it did not leave a transaction open.
    expect((await a.query("SELECT pg_current_xact_id_if_assigned() IS NULL AS idle")).rows[0].idle).toBe(true);
    await a.query("SELECT 1");
  });

  test("an aborted transaction answers project_lock_failed with its SQLSTATE and nothing else", async () => {
    const { projectId, app } = await provisionedProject();
    const a = await connect(app);
    await a.query(BEGIN_RC);
    await a.query("SELECT 1/0").catch(() => {});
    const result = await acquireProjectTransactionLock(a, projectId);
    expect(result).toEqual({ ok: false, code: "project_lock_failed", errorCode: "25P02" });
    await a.query("ROLLBACK");
  });

  test("a backend terminated while waiting is a fixed failure with the SQLSTATE, never a message", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    expect(await begin(a, projectId)).toEqual({ ok: true });
    await b.query(BEGIN_RC);
    const pid = (await b.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const waiting = acquireProjectTransactionLock(b, projectId, { waitMs: 10_000, pollMs: 20 });
    await Bun.sleep(100);
    await inspect.query("SELECT pg_terminate_backend($1)", [pid]);
    // The waiter is normally between two polls when the session ends, so the next statement fails on a dead
    // connection (a Node error without a SQLSTATE); if the FATAL 57P01 (admin_shutdown) lands mid-statement it carries
    // that code. Either way: the fixed code, at most that one SQLSTATE, and no message text.
    const result = await waiting;
    expect(result).toMatchObject({ ok: false, code: "project_lock_failed" });
    expect(Object.keys(result).every((key) => ["ok", "code", "errorCode"].includes(key))).toBe(true);
    expect([undefined, "57P01"]).toContain((result as { errorCode?: string }).errorCode);
    expect(JSON.stringify(result)).not.toMatch(/terminat|connection|Client/i);
    await a.query("ROLLBACK");
  });

  test("a lock taken after a SAVEPOINT is lost on ROLLBACK TO it, one taken before survives: take it at the top level, first", async () => {
    const { projectId, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);

    await a.query(BEGIN_RC);
    await a.query("SAVEPOINT s");
    expect(await acquireProjectTransactionLock(a, projectId, { waitMs: 0 })).toEqual({ ok: true });
    await a.query("ROLLBACK TO SAVEPOINT s");
    expect(await begin(b, projectId, { waitMs: 0 })).toEqual({ ok: true }); // the limit: released
    await b.query("ROLLBACK");
    await a.query("ROLLBACK");

    expect(await begin(a, projectId)).toEqual({ ok: true });
    await a.query("SAVEPOINT s");
    await a.query("ROLLBACK TO SAVEPOINT s");
    await b.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(b, projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
    await b.query("ROLLBACK");
    await a.query("ROLLBACK");
  });

  test("tenant SQL cannot end the transaction with COMMIT, ROLLBACK, END or ABORT (manyforge.apply refuses, 0A000): the lock stays held while the transaction is healthy, and a refusal aborts it", async () => {
    const { projectId, names, app } = await provisionedProject();
    const a = await connect(app);
    const b = await connect(app);
    const inspect = await inspector(names);
    for (const ending of ["COMMIT", "ROLLBACK", "END", "ABORT"]) {
      expect(await begin(a, projectId)).toEqual({ ok: true });
      await a.query("SELECT manyforge.apply($1)", ["SELECT 1"]); // ordinary SQL: the lock stays
      await b.query(BEGIN_RC);
      expect(await acquireProjectTransactionLock(b, projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
      await b.query("ROLLBACK");
      await expect(a.query("SELECT manyforge.apply($1)", [ending])).rejects.toMatchObject({ code: "0A000" });
      expect(await a.query("COMMIT").then((r) => r.command)).toBe("ROLLBACK"); // the refusal aborted it; nothing commits
      expect(await anyAdvisory(inspect)).toBe(0);
    }
  });
});

describe("the provisioner's in-database transactions", () => {
  test("a re-drive while another session holds the project lock times out as lock_timeout, changes nothing, records nothing; it succeeds once released", async () => {
    const { projectId, names, app } = await provisionedProject();
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 1 });
    const holder = await connect(app);
    const inspect = await inspector(names);
    expect(await begin(holder, projectId)).toEqual({ ok: true });

    // An upgrade (a higher layout version) is a re-drive of a ready row.
    // A 30 s maintenance bound: if the in-database stage waited for the project lock, this would take that long.
    const upgrader = provisioner({ schemaVersion: 2, lockWaitMs: 30_000 });
    const started = Date.now();
    expect(await upgrader.ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "lock_timeout" } });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 1, failureReason: null });
    // The provisioner's waiter was polling, never queued, and the holder is intact.
    expect(await projectLockRows(inspect, projectId)).toEqual([{ granted: true, subid: 2 }]);

    await holder.query("ROLLBACK");
    expect(await upgrader.ensureProvisioned(projectId)).toMatchObject({ ok: true, alreadyReady: false, schemaVersion: 2 });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 2 });
    // The run released the lock when its own transactions ended.
    expect(await anyAdvisory(inspect)).toBe(0);
  });

  test("another project proceeds while this one's lock is held: the refusal is immediate and spends none of the maintenance wait", async () => {
    const one = await provisionedProject();
    const two = await provisionedProject();
    const holder = await connect(one.app);
    expect(await begin(holder, one.projectId)).toEqual({ ok: true });

    const upgrader = provisioner({ schemaVersion: 2, lockWaitMs: 30_000 });
    const started = Date.now();
    const [first, second] = await Promise.all([upgrader.ensureProvisioned(one.projectId), upgrader.ensureProvisioned(two.projectId)]);
    expect(first).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "lock_timeout" } });
    expect(second).toMatchObject({ ok: true, alreadyReady: false, schemaVersion: 2 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(store.get(one.projectId)).toMatchObject({ state: "ready", schemaVersion: 1, failureReason: null });
    expect(store.get(two.projectId)).toMatchObject({ state: "ready", schemaVersion: 2 });

    // The refused run released its maintenance-database lock: another session can take it at once.
    const maintenance = await connect(ADMIN_URL as string);
    const key = `manyforge-data:${one.projectId}`;
    const sql = "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8)) AS got";
    expect((await maintenance.query(sql, [key])).rows[0].got).toBe(true);
    await maintenance.query("SELECT pg_catalog.pg_advisory_unlock_all()");
    await holder.query("ROLLBACK");
  });

  test("contention that begins after the schema stage committed refuses the default-privileges stage; the row stays ready at the old version, the schema work stays committed, and the next run completes", async () => {
    const { projectId, names, app } = await provisionedProject();
    const inspect = await inspector(names);
    const helper = await connect(app);
    const defaultsFor = async () =>
      (
        await inspect.query(
          `SELECT count(*)::int AS n FROM pg_default_acl d, aclexplode(d.defaclacl) a /* one row per privilege */
            WHERE d.defaclrole = $1::name::regrole AND d.defaclnamespace = 'public'::regnamespace AND d.defaclobjtype = 'r'
              AND a.grantee = $2::name::regrole`,
          [names.appRole, names.anonRole],
        )
      ).rows[0].n as number;
    const roleFunction = async () => (await inspect.query("SELECT to_regprocedure('auth.role()') IS NOT NULL AS present")).rows[0].present as boolean;

    // Drift both stages repair: a helper function the schema stage re-creates, default privileges the second stage re-grants.
    await inspect.query("DROP FUNCTION auth.role()");
    await inspect.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${names.appRole}" IN SCHEMA public REVOKE ALL ON TABLES FROM "${names.anonRole}", "${names.userRole}"`);
    expect(await roleFunction()).toBe(false);
    expect(await defaultsFor()).toBe(0);

    // Test-only interposer: hold the provisioner's connection to this project database just before its second
    // in-database transaction begins, so contention can start exactly after the first one committed.
    const { reached, release, restore } = pauseSecondStage(names.database);
    try {
      const upgrader = provisioner({ schemaVersion: 2, lockWaitMs: 30_000 });
      const run = upgrader.ensureProvisioned(projectId);
      await reached;
      // The schema stage has committed and released its lock; a migration-style holder now takes the project lock.
      expect(await roleFunction()).toBe(true);
      expect(await begin(helper, projectId)).toEqual({ ok: true });
      release();
      expect(await run).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "lock_timeout" } });
    } finally {
      restore();
    }
    // Staged, not atomic: the first stage's work stays; the second did not run; nothing is recorded; the layout version is still the old one.
    expect(await roleFunction()).toBe(true);
    expect(await defaultsFor()).toBe(0);
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 1, failureReason: null });

    await helper.query("ROLLBACK");
    expect(await provisioner({ schemaVersion: 2 }).ensureProvisioned(projectId)).toMatchObject({ ok: true, alreadyReady: false, schemaVersion: 2 });
    expect(await defaultsFor()).toBe(4); // SELECT, INSERT, UPDATE, DELETE on tables, re-granted by the second stage
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 2 });
    expect(await anyAdvisory(inspect)).toBe(0);
  });

  test("recoverCredentials and reconcile take the same bounded path and leave a ready row ready", async () => {
    const { projectId, app } = await provisionedProject();
    const holder = await connect(app);
    expect(await begin(holder, projectId)).toEqual({ ok: true });

    const recovering = provisioner({ lockWaitMs: 30_000, recoveryCooldownMs: 1 });
    expect(await recovering.recoverCredentials(projectId)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "lock_timeout" } });
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null });

    const reconciling = provisioner({ schemaVersion: 3, lockWaitMs: 30_000 });
    expect(await reconciling.reconcile()).toEqual({
      attempted: 1,
      ready: [],
      failed: [{ projectId, error: { code: "provisioning_failed", reason: "lock_timeout" } }],
    });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 1 });

    await holder.query("ROLLBACK");
    expect(await reconciling.reconcile()).toMatchObject({ attempted: 1, ready: [projectId], failed: [] });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 3 });
  });

  test("every DDL command the schema stage and the default-privileges stage run is issued while the backend holds the project lock (observed by an event trigger)", async () => {
    const { projectId, names } = await provisionedProject();
    const inspect = await inspector(names);
    const { namespace, key } = projectLockKey(projectId);
    // Superuser-owned audit: at the start of every DDL command in this database, was the project lock held by this backend?
    await inspect.query(`
      CREATE SCHEMA lockaudit;
      CREATE TABLE lockaudit.seen (n bigint GENERATED ALWAYS AS IDENTITY, tag text NOT NULL, held boolean NOT NULL, iso text NOT NULL, dflt text NOT NULL);
      CREATE FUNCTION lockaudit.note() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $f$
      BEGIN
        INSERT INTO lockaudit.seen (tag, held, iso, dflt) SELECT tg_tag, EXISTS (
          SELECT 1 FROM pg_catalog.pg_locks l
           WHERE l.locktype = 'advisory' AND l.pid = pg_catalog.pg_backend_pid() AND l.granted AND l.objsubid = 2
             AND l.classid::int8 = ${namespace >>> 0} AND l.objid::int8 = ${key >>> 0}),
          pg_catalog.current_setting('transaction_isolation'), pg_catalog.current_setting('default_transaction_isolation');
      END $f$;
      CREATE EVENT TRIGGER lockaudit_start ON ddl_command_start EXECUTE FUNCTION lockaudit.note();`);
    // Negative control: DDL outside any lock is recorded as not held, so the audit can tell.
    await inspect.query("CREATE TABLE public.control_unlocked ()");
    expect((await inspect.query("SELECT held FROM lockaudit.seen WHERE tag = 'CREATE TABLE'")).rows).toEqual([{ held: false }]);
    await inspect.query("TRUNCATE lockaudit.seen");

    // The admin login's own default is REPEATABLE READ (a URL option, as an operator might set): the stages must override it.
    expect(await provisioner({ schemaVersion: 2 }, repeatableReadDefaultUrl()).ensureProvisioned(projectId)).toMatchObject({ ok: true, alreadyReady: false });
    const seen = (await inspect.query("SELECT tag, held, iso, dflt FROM lockaudit.seen ORDER BY n")).rows as Array<{ tag: string; held: boolean; iso: string; dflt: string }>;
    const tags = new Set(seen.map((row) => row.tag));
    // Both stages ran: schema/function/table/policy/ACL DDL of the platform SQL, and ALTER DEFAULT PRIVILEGES.
    for (const tag of ["CREATE FUNCTION", "ALTER TABLE", "ALTER DEFAULT PRIVILEGES"]) expect(tags.has(tag)).toBe(true);
    expect(seen.length).toBeGreaterThan(10);
    expect(seen.filter((row) => !row.held)).toEqual([]);
    expect(seen.filter((row) => row.iso !== "read committed")).toEqual([]);
    expect(new Set(seen.map((row) => row.dflt))).toEqual(new Set(["repeatable read"])); // the override was real, and was overridden
  });

  test("a re-drive does not wait on the project lock held for a migration that has already committed, and does not change the project's ACLs or holds", async () => {
    const { projectId, names, app } = await provisionedProject();
    const inspect = await inspector(names);
    const fingerprint = async () =>
      (
        await inspect.query(
          `SELECT 'ns' AS k, nspname::text AS n, nspacl::text AS acl FROM pg_namespace WHERE nspname IN ('public','auth','manyforge')
            UNION ALL SELECT 'cls', relname::text, relacl::text FROM pg_class WHERE relnamespace IN ('public'::regnamespace, 'manyforge'::regnamespace) AND relkind IN ('r','S')
            UNION ALL SELECT 'def', defaclrole::regrole::text || defaclobjtype::text, defaclacl::text FROM pg_default_acl
            UNION ALL SELECT 'db', datname::text, datacl::text FROM pg_database WHERE datname = current_database()
            ORDER BY 1, 2, 3`,
        )
      ).rows;
    const holder = await connect(app);
    expect(await begin(holder, projectId)).toEqual({ ok: true });
    await holder.query("SELECT manyforge.apply($1)", [MIGRATION_1]);
    await holder.query("COMMIT");
    const before = await fingerprint();
    const held = store.get(projectId)?.holdReason ?? null;

    const started = Date.now();
    expect(await provisioner({ schemaVersion: 2, lockWaitMs: 5_000 }).ensureProvisioned(projectId)).toMatchObject({ ok: true, alreadyReady: false });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await fingerprint()).toEqual(before);
    expect(store.get(projectId)?.holdReason ?? null).toBe(held);
    expect(await anyAdvisory(inspect)).toBe(0);
  });

  test("two provisioner re-drives from separate instances still serialise and both succeed (the new lock does not deadlock the maintenance lock)", async () => {
    const { projectId } = await provisionedProject();
    const results = await Promise.all([
      provisioner({ schemaVersion: 2, lockWaitMs: 30_000 }).ensureProvisioned(projectId),
      provisioner({ schemaVersion: 2, lockWaitMs: 30_000 }).ensureProvisioned(projectId),
    ]);
    for (const result of results) expect(result).toMatchObject({ ok: true });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: 2 });
  });
});
