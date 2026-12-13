/**
 * Real-PostgreSQL tests of the read-only, bounded migration-ledger decisions (ADR 0009, Block 2). Run
 * with `bun run test:pg migration-ledger` (set `MANYFORGE_TEST_PG_MAJOR=16` or `17`). Not part of the
 * default `bun run test`.
 *
 * The code under test runs on a really provisioned project, as the unprivileged managed `_app` login
 * on a trusted (pinned search path) connection, inside a `BEGIN ISOLATION LEVEL READ COMMITTED`
 * transaction that already holds the project lock, which is exactly the state the future runner will
 * hand it. Fixture rows are written either through the same `_app` login (what an agent can do) or by
 * the superuser (bulk history and catalog tampering only); the superuser is never used to run the
 * behaviour under test.
 *
 * What this does NOT show: that a runner calls it (there is none), that a well-formed history is
 * authentic or in insertion order (it is not evidence of authorship or order: see the forged-but-
 * well-formed rows below, which are accepted on purpose; the transactional delta gate owns that), the
 * server-side cost of the read (the bound is on rows returned to the client, measured below; elapsed
 * time and I/O are not bounded or asserted here), or hostile tenant SQL.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import {
  ROLE_PASSWORD_COLUMN,
  SECRET_COLUMN,
  createAuthCrypto,
  deriveProjectNames,
  openTrustedClient,
  type AuthCrypto,
} from "@manyforge/auth-service";
import { DeploymentStore, ProjectAuthStore, ProjectDataStore, openStorage, type Storage } from "@manyforge/storage";
import {
  MAX_LEDGER_HISTORY,
  canonicalMigrationId,
  decideMigrationFromLedger,
  migrationChecksum,
  type MigrationCandidate,
  type MigrationLedgerDecision,
} from "../migration-ledger";
import { deriveDataNames } from "../names";
import { acquireProjectTransactionLock, projectLockKey } from "../project-lock";
import { DataProvisioner } from "../provisioner";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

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
};

/** A fresh, really provisioned project (auth marked ready in the control plane only, as the other data tests do). */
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
  return { projectId, names: deriveDataNames(projectId), app: p.getAppConnectionString(projectId) as string };
}

/** `_app` allows two connections per project; no test opens a third. */
async function trustedApp(f: Fixture): Promise<Client> {
  const client = await openTrustedClient(f.app);
  clients.push(client);
  return client;
}
async function plainApp(f: Fixture): Promise<Client> {
  const client = new Client({ connectionString: f.app });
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
/** Fixture writes and catalog tampering only, never the behaviour under test. */
async function superuser(f: Fixture): Promise<Client> {
  const client = new Client({ connectionString: urlFor(SUPERUSER_URL as string, f.names.database) });
  client.on("error", () => {});
  await client.connect();
  clients.push(client);
  return client;
}

/** Wraps a client so every statement sent and the number of rows each returned are recorded. */
function recording(c: Client): { client: Pick<Client, "query">; sent: string[]; returned: number[] } {
  const sent: string[] = [];
  const returned: number[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      sent.push(sql);
      const result = await c.query(sql, params);
      returned.push(result.rows.length);
      return result;
    },
  } as unknown as Pick<Client, "query">;
  return { client, sent, returned };
}

const BEGIN_RC = "BEGIN ISOLATION LEVEL READ COMMITTED";
/** The state the runner hands the decision: READ COMMITTED transaction, project lock held. */
async function lockedTransaction(c: Client, projectId: string): Promise<void> {
  await c.query(BEGIN_RC);
  expect(await acquireProjectTransactionLock(c, projectId, { waitMs: 0 })).toEqual({ ok: true });
}

const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000);
const idOf = (i: number, name = "step") => canonicalMigrationId({ plannedAt: at(i), name });
const sqlOf = (i: number) => `create table t${String(i)} (id int);`;
const candidateOf = (i: number, sql = sqlOf(i), name = "step"): MigrationCandidate => ({ id: idOf(i, name), checksum: migrationChecksum(sql) });

/** Appends a ledger row the way an agent's `_app` session could (append-only, any value). */
async function appendRow(c: Client, id: string, checksum: Buffer): Promise<void> {
  await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1::text, $2::bytea)", [id, checksum]);
}
const appendMigration = (c: Client, i: number, sql = sqlOf(i), name = "step") => appendRow(c, idOf(i, name), migrationChecksum(sql));

async function ledgerRows(c: Client): Promise<unknown[]> {
  return (await c.query("SELECT id, encode(checksum, 'hex') AS checksum, seq::text AS seq, applied_at FROM manyforge.migrations ORDER BY seq")).rows;
}

async function decide(f: Fixture, c: Client, candidate: MigrationCandidate): Promise<MigrationLedgerDecision> {
  await lockedTransaction(c, f.projectId);
  try {
    return await decideMigrationFromLedger(c, f.projectId, candidate);
  } finally {
    await c.query("ROLLBACK");
  }
}

describe("decisions on a real ledger", () => {
  test("an empty ledger applies; newer applies; same id and checksum is already applied; changed checksum conflicts; older is out of order", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    expect(await decide(f, app, candidateOf(5))).toEqual({ ok: true, decision: "apply", ledgerSize: 0 });

    await appendMigration(app, 5);
    await appendMigration(app, 7);
    expect(await decide(f, app, candidateOf(5))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
    expect(await decide(f, app, candidateOf(7))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
    expect(await decide(f, app, candidateOf(7, `${sqlOf(7)} `))).toEqual({ ok: false, code: "migration_conflict" });
    expect(await decide(f, app, candidateOf(5, sqlOf(5).replace("t5", "t6")))).toEqual({ ok: false, code: "migration_conflict" });
    expect(await decide(f, app, candidateOf(6))).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(await decide(f, app, candidateOf(2))).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(await decide(f, app, candidateOf(8))).toEqual({ ok: true, decision: "apply", ledgerSize: 2 });
  });

  test("the checksum is the exact UTF-8 bytes: PostgreSQL's own sha256 of the same text agrees, for hostile encodings too", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const samples = ["select 1;", "select 'é€😀';\r\n", "﻿select 1;", "é", "é", "select 1;\n\n", " ", ""];
    for (const sql of samples) {
      const { rows } = await app.query<{ h: string }>("SELECT encode(pg_catalog.sha256(pg_catalog.convert_to($1::text, 'UTF8')), 'hex') AS h", [sql]);
      expect(migrationChecksum(sql).toString("hex")).toBe(rows[0]?.h as string);
    }
    // The stored bytea of one of them decides as already applied, and a 1-byte difference conflicts.
    const sql = samples[1] as string;
    await appendRow(app, idOf(1), migrationChecksum(sql));
    expect(await decide(f, app, candidateOf(1, sql))).toMatchObject({ ok: true, decision: "already_applied" });
    expect(await decide(f, app, candidateOf(1, sql.replace("\r\n", "\n")))).toEqual({ ok: false, code: "migration_conflict" });
  });

  test("identity gaps are tolerated: rolled-back and failed inserts burn seq values and change nothing", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await appendMigration(app, 1);
    for (let i = 0; i < 3; i++) {
      await app.query("BEGIN");
      await appendMigration(app, 90 + i);
      await app.query("ROLLBACK");
    }
    await expect(appendMigration(app, 1)).rejects.toThrow(); // duplicate id: consumes a value too
    await appendMigration(app, 2);
    const seqs = (await ledgerRows(app)).map((r) => Number((r as { seq: string }).seq));
    expect(seqs).toHaveLength(2);
    expect((seqs[1] as number) - (seqs[0] as number)).toBeGreaterThan(1); // there really is a gap
    expect(await decide(f, app, candidateOf(1))).toMatchObject({ decision: "already_applied", ledgerSize: 2 });
    expect(await decide(f, app, candidateOf(3))).toEqual({ ok: true, decision: "apply", ledgerSize: 2 });
  });

  test("order is the plain id order, whatever the database collation does with `_`", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const stamp = "20260301000000";
    await appendRow(app, `${stamp}_ab`, migrationChecksum("x"));
    // `_a_b` < `_ab` in code-unit order ('_' 0x5f < 'b' 0x62), whatever a locale collation says.
    expect(await decide(f, app, { id: `${stamp}_a_b`, checksum: migrationChecksum("y") })).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(await decide(f, app, { id: `${stamp}_ac`, checksum: migrationChecksum("y") })).toMatchObject({ decision: "apply" });
  });

  test("a read is read-only: no write, no transaction id, no extra lock, and the transaction stays usable", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const inspect = await superuser(f);
    await appendMigration(app, 1);
    const before = await ledgerRows(app);
    const statsBefore = (await inspect.query("SELECT n_tup_ins::int AS i, n_tup_upd::int AS u, n_tup_del::int AS d FROM pg_stat_user_tables WHERE schemaname = 'manyforge' AND relname = 'migrations'")).rows;

    await lockedTransaction(app, f.projectId);
    expect(await decideMigrationFromLedger(app, f.projectId, candidateOf(2))).toMatchObject({ decision: "apply" });
    expect(await decideMigrationFromLedger(app, f.projectId, candidateOf(1))).toMatchObject({ decision: "already_applied" });
    expect(await decideMigrationFromLedger(app, f.projectId, candidateOf(1, "other"))).toMatchObject({ code: "migration_conflict" });
    // No write happened: no transaction id was assigned; the only advisory lock is still the project's.
    const state = (await app.query<{ xid: string | null; locks: number }>(
      `SELECT pg_catalog.pg_current_xact_id_if_assigned()::text AS xid,
              (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS locks`,
    )).rows[0];
    expect(state).toEqual({ xid: null, locks: 1 });
    expect((await app.query("SELECT current_setting('transaction_isolation') AS i, current_setting('search_path') AS p")).rows[0]).toEqual({ i: "read committed", p: "pg_catalog, pg_temp" });
    await app.query("ROLLBACK");

    expect(await ledgerRows(app)).toEqual(before);
    expect((await inspect.query("SELECT n_tup_ins::int AS i, n_tup_upd::int AS u, n_tup_del::int AS d FROM pg_stat_user_tables WHERE schemaname = 'manyforge' AND relname = 'migrations'")).rows).toEqual(statsBefore);
  });

  test("READ COMMITTED: rows another session commits while this transaction holds the lock are seen; uncommitted ones are not", async () => {
    const f = await provisionedProject();
    const a = await trustedApp(f);
    const b = await trustedApp(f);
    await lockedTransaction(a, f.projectId);
    expect(await decideMigrationFromLedger(a, f.projectId, candidateOf(1))).toMatchObject({ decision: "apply", ledgerSize: 0 });

    await b.query("BEGIN");
    await appendMigration(b, 1);
    expect(await decideMigrationFromLedger(a, f.projectId, candidateOf(1))).toMatchObject({ decision: "apply", ledgerSize: 0 }); // not yet committed
    await b.query("COMMIT");
    expect(await decideMigrationFromLedger(a, f.projectId, candidateOf(1))).toMatchObject({ decision: "already_applied", ledgerSize: 1 });
    expect(await decideMigrationFromLedger(a, f.projectId, candidateOf(0))).toEqual({ ok: false, code: "migration_out_of_order" });
    await a.query("ROLLBACK");
  });
});

describe("an inconsistent or forged history", () => {
  test("rows that are not canonical, that have a short checksum, an oversized id, or ids that do not increase along seq make the ledger invalid", async () => {
    const forged: Array<[string, (c: Client) => Promise<void>]> = [
      ["non-canonical id", (c) => appendRow(c, "not-a-migration", migrationChecksum("x"))],
      ["upper case", (c) => appendRow(c, "20260101000000_Create", migrationChecksum("x"))],
      ["impossible date", (c) => appendRow(c, "20261301000000_x", migrationChecksum("x"))],
      ["31-byte checksum", (c) => appendRow(c, idOf(1), Buffer.alloc(31, 1))],
      ["33-byte checksum", (c) => appendRow(c, idOf(1), Buffer.alloc(33, 1))],
      ["empty checksum", (c) => appendRow(c, idOf(1), Buffer.alloc(0))],
      ["oversized id", (c) => appendRow(c, `20260101000000_${"x".repeat(200_000)}`, migrationChecksum("x"))],
      [
        "ids not increasing along seq",
        async (c) => {
          await appendMigration(c, 5);
          await appendMigration(c, 3);
        },
      ],
    ];
    for (const [label, forge] of forged) {
      const f = await provisionedProject();
      const app = await trustedApp(f);
      await forge(app);
      for (const candidate of [candidateOf(9), candidateOf(1), candidateOf(5), candidateOf(3)]) {
        expect({ label, decision: await decide(f, app, candidate) }).toEqual({ label, decision: { ok: false, code: "ledger_invalid" } });
      }
      // The refusal leaves a healthy transaction behind and writes nothing.
      await lockedTransaction(app, f.projectId);
      await decideMigrationFromLedger(app, f.projectId, candidateOf(9));
      expect((await app.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
      await app.query("ROLLBACK");
      // Release this project's `_app` slots before the next fixture reuses the connection budget.
      await app.end();
      clients.splice(clients.indexOf(app), 1);
    }
  }, 120_000);

  test("a well-formed row that no migration ever produced is ACCEPTED: this is consistency, not authorship (the delta gate owns that)", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await appendRow(app, idOf(1), migrationChecksum("something that never ran"));
    expect(await decide(f, app, candidateOf(1, "something that never ran"))).toMatchObject({ ok: true, decision: "already_applied" });
  });
});

describe("seq: duplicates, canonical values, and what it does not prove", () => {
  const OVERRIDE = "INSERT INTO manyforge.migrations (id, checksum, seq) OVERRIDING SYSTEM VALUE VALUES ($1::text, $2::bytea, $3::bigint)";

  test("a duplicate seq, written by an ordinary administrator-owned fixture, is invalid in both physical orders", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const admin = await superuser(f);
    // Ids increase either way you read them, so only the repeated seq can condemn this history.
    for (const order of [[1, 2], [2, 1]] as const) {
      await admin.query("DELETE FROM manyforge.migrations");
      for (const i of order) await admin.query(OVERRIDE, [idOf(i), migrationChecksum(sqlOf(i)), "7"]);
      const seqs = (await admin.query("SELECT seq::text AS s FROM manyforge.migrations")).rows.map((r) => r.s);
      expect(seqs).toEqual(["7", "7"]);
      for (const c of [candidateOf(1), candidateOf(2), candidateOf(3)]) {
        expect({ order, decision: await decide(f, app, c) }).toEqual({ order, decision: { ok: false, code: "ledger_invalid" } });
      }
    }
  });

  test("seq values that are not canonical positive integers are invalid, large ones and gaps are fine", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const admin = await superuser(f);
    for (const bad of ["0", "-1", "-9223372036854775808"]) {
      await admin.query("DELETE FROM manyforge.migrations");
      await admin.query(OVERRIDE, [idOf(1), migrationChecksum(sqlOf(1)), bad]);
      expect({ bad, decision: await decide(f, app, candidateOf(2)) }).toEqual({ bad, decision: { ok: false, code: "ledger_invalid" } });
    }
    await admin.query("DELETE FROM manyforge.migrations");
    await admin.query(OVERRIDE, [idOf(1), migrationChecksum(sqlOf(1)), "3"]);
    await admin.query(OVERRIDE, [idOf(2), migrationChecksum(sqlOf(2)), "9223372036854775807"]);
    expect(await decide(f, app, candidateOf(2))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
    expect(await decide(f, app, candidateOf(3))).toEqual({ ok: true, decision: "apply", ledgerSize: 2 });
  });

  test("a recorded seq proves neither insertion order nor authorship: `_app` itself can choose it, and a consistent-looking history is accepted", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    // The later migration is inserted FIRST, with the higher seq it chose; the earlier one second, with a lower seq.
    await app.query(OVERRIDE, [idOf(2), migrationChecksum(sqlOf(2)), "20"]);
    await app.query(OVERRIDE, [idOf(1), migrationChecksum(sqlOf(1)), "10"]);
    const heapOrder = (await app.query("SELECT id FROM manyforge.migrations")).rows.map((r) => r.id);
    expect(heapOrder).toEqual([idOf(2), idOf(1)]);
    expect(await decide(f, app, candidateOf(1))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
    expect(await decide(f, app, candidateOf(3))).toEqual({ ok: true, decision: "apply", ledgerSize: 2 });
  });
});

describe("bounds", () => {
  const bulk = (count: number, from = 0) =>
    `INSERT INTO manyforge.migrations (id, checksum)
       SELECT to_char(timestamp '2020-01-01 00:00:00' + (g * interval '1 second'), 'YYYYMMDDHH24MISS') || '_m',
              sha256(convert_to(g::text, 'UTF8'))
         FROM generate_series(${String(from)}, ${String(from + count - 1)}) g`;
  const nth = (i: number): MigrationCandidate => ({
    id: canonicalMigrationId({ plannedAt: new Date(Date.UTC(2020, 0, 1) + i * 1000), name: "m" }),
    checksum: migrationChecksum(String(i)),
  });

  test("exactly the maximum is readable; at the maximum nothing more is applied; one over, or far over, is refused", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const inspect = await superuser(f);
    await inspect.query(bulk(MAX_LEDGER_HISTORY));
    expect((await inspect.query("SELECT count(*)::int AS n FROM manyforge.migrations")).rows[0]).toEqual({ n: MAX_LEDGER_HISTORY });

    expect(await decide(f, app, nth(0))).toEqual({ ok: true, decision: "already_applied", ledgerSize: MAX_LEDGER_HISTORY });
    expect(await decide(f, app, nth(MAX_LEDGER_HISTORY - 1))).toMatchObject({ decision: "already_applied" });
    expect(await decide(f, app, { id: nth(7).id, checksum: migrationChecksum("different") })).toEqual({ ok: false, code: "migration_conflict" });
    expect(await decide(f, app, { id: "20190101000000_before", checksum: migrationChecksum("x") })).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(await decide(f, app, nth(MAX_LEDGER_HISTORY + 5))).toEqual({ ok: false, code: "ledger_full" });

    await inspect.query(bulk(1, MAX_LEDGER_HISTORY));
    expect(await decide(f, app, nth(0))).toEqual({ ok: false, code: "ledger_too_large" });
    expect(await decide(f, app, nth(MAX_LEDGER_HISTORY + 5))).toEqual({ ok: false, code: "ledger_too_large" });

    // Far larger than the bound: the same answer, and at most MAX+1 rows ever reach this process. (This measures the
    // rows returned to the client; it says nothing about the server's own time or I/O, which are not asserted.)
    await inspect.query(bulk(40_000, MAX_LEDGER_HISTORY + 1));
    expect((await inspect.query("SELECT count(*)::int AS n FROM manyforge.migrations")).rows[0]).toEqual({ n: MAX_LEDGER_HISTORY + 1 + 40_000 });
    await lockedTransaction(app, f.projectId);
    const spy = recording(app);
    expect(await decideMigrationFromLedger(spy.client, f.projectId, nth(0))).toEqual({ ok: false, code: "ledger_too_large" });
    await app.query("ROLLBACK");
    expect(spy.sent).toHaveLength(3);
    expect(spy.returned).toEqual([1, 1, MAX_LEDGER_HISTORY + 1]);
  }, 120_000);
});

describe("preconditions are enforced against the real session", () => {
  test("outside a transaction nothing is held, so it refuses; a plain connection (search_path public) refuses; a REPEATABLE READ transaction refuses", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await appendMigration(app, 1);
    // No transaction, no lock.
    expect(await decideMigrationFromLedger(app, f.projectId, candidateOf(2))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    // Transaction but no lock.
    await app.query(BEGIN_RC);
    expect(await decideMigrationFromLedger(app, f.projectId, candidateOf(2))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    await app.query("ROLLBACK");
    // REPEATABLE READ with the lock taken by hand (the helper itself refuses that level).
    const { namespace, key } = projectLockKey(f.projectId);
    await app.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await app.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4)", [namespace, key]);
    expect(await decideMigrationFromLedger(app, f.projectId, candidateOf(2))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    await app.query("ROLLBACK");
    await app.end();
    clients.splice(clients.indexOf(app), 1);

    // The role's default search path is `public`: not trusted, so the decision refuses.
    const plain = await plainApp(f);
    expect((await plain.query("SHOW search_path")).rows[0]).toEqual({ search_path: "public" });
    await lockedTransaction(plain, f.projectId);
    const spy = recording(plain);
    expect(await decideMigrationFromLedger(spy.client, f.projectId, candidateOf(2))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    // Only the operator-free probe was sent: nothing that resolves operators through the untrusted path ran.
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0]).toContain("pg_catalog.current_setting('search_path')");
    await plain.query("ROLLBACK");
    // Pinned in-session, the very same connection is accepted.
    await plain.query("SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', false)");
    await lockedTransaction(plain, f.projectId);
    expect(await decideMigrationFromLedger(plain, f.projectId, candidateOf(2))).toMatchObject({ decision: "apply" });
    await plain.query("ROLLBACK");
  });

  test("another project's id, a role other than `_app`, and an aborted transaction are refused", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const other = "prj_00000000-0000-4000-8000-0000000000aa";
    const otherKey = projectLockKey(other);

    // The other project's lock is held, so only the database name (and nothing else) is wrong.
    await app.query(BEGIN_RC);
    await app.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4)", [otherKey.namespace, otherKey.key]);
    expect(await decideMigrationFromLedger(app, other, candidateOf(1))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    await app.query("ROLLBACK");

    // A different role on the right database, lock held, trusted path: refused (superuser here is only a stand-in role).
    const su = await superuser(f);
    await su.query("SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', false)");
    await lockedTransaction(su, f.projectId);
    expect(await decideMigrationFromLedger(su, f.projectId, candidateOf(1))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    await su.query("ROLLBACK");

    // An aborted transaction answers with the SQLSTATE only.
    await lockedTransaction(app, f.projectId);
    await expect(app.query("SELECT 1/0")).rejects.toThrow();
    const result = await decideMigrationFromLedger(app, f.projectId, candidateOf(1));
    expect(result).toEqual({ ok: false, code: "ledger_read_failed", errorCode: "25P02" });
    await app.query("ROLLBACK");
  });

  test("if the ledger's row-level security could hide rows, the decision refuses instead of reading an empty ledger", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const su = await superuser(f);
    await appendMigration(app, 1);
    const table = "manyforge.migrations";
    const policyFor = (name: string) => `${name} ON ${table}`;
    const bare = async (sql: string) => {
      await su.query(sql);
    };
    const refused = async () => expect(await decide(f, app, candidateOf(1))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    const accepted = async () => expect(await decide(f, app, candidateOf(1))).toMatchObject({ decision: "already_applied" });
    await accepted();

    // 1. No SELECT policy at all: `_app` would read zero rows, and without this check the migration would look new.
    await bare(`DROP POLICY ${policyFor("migrations_app_select")}`);
    await lockedTransaction(app, f.projectId);
    expect((await app.query("SELECT count(*)::int AS n FROM manyforge.migrations")).rows[0]).toEqual({ n: 0 });
    await app.query("ROLLBACK");
    await refused();
    await bare(`CREATE POLICY migrations_app_select ON ${table} FOR SELECT TO "${f.names.appRole}" USING (true)`);
    await accepted();

    // 2. A narrowed qualification.
    await bare(`ALTER POLICY migrations_app_select ON ${table} USING (id > 'zzz')`);
    await refused();
    await bare(`ALTER POLICY migrations_app_select ON ${table} USING (true)`);
    await accepted();

    // 3. A restrictive policy next to the permissive one.
    await bare(`CREATE POLICY hide_some ON ${table} AS RESTRICTIVE FOR SELECT TO "${f.names.appRole}" USING (id < 'z')`);
    await refused();
    await bare(`DROP POLICY ${policyFor("hide_some")}`);
    await accepted();

    // 4. A policy for another role only.
    await bare(`DROP POLICY ${policyFor("migrations_app_select")}`);
    await bare(`CREATE POLICY migrations_app_select ON ${table} FOR SELECT TO "${f.names.userRole}" USING (true)`);
    await refused();
    await bare(`DROP POLICY ${policyFor("migrations_app_select")}`);
    await bare(`CREATE POLICY migrations_app_select ON ${table} FOR SELECT TO "${f.names.appRole}" USING (true)`);
    // 5. A policy for INSERT only does not count as a SELECT policy.
    await bare(`DROP POLICY ${policyFor("migrations_app_select")}`);
    await bare(`CREATE POLICY insert_only ON ${table} FOR INSERT TO "${f.names.appRole}" WITH CHECK (true)`);
    await refused();
    await bare(`DROP POLICY ${policyFor("insert_only")}`);
    await bare(`CREATE POLICY migrations_app_select ON ${table} FOR SELECT TO "${f.names.appRole}" USING (true)`);
    await accepted();
  }, 120_000);
});

describe("the project lock and concurrent platform work", () => {
  test("the decision does not take or release the lock: a second session still cannot get it until the first transaction ends", async () => {
    const f = await provisionedProject();
    const a = await trustedApp(f);
    const b = await trustedApp(f);
    await lockedTransaction(a, f.projectId);
    expect(await decideMigrationFromLedger(a, f.projectId, candidateOf(1))).toMatchObject({ decision: "apply" });
    await b.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(b, f.projectId, { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
    await b.query("ROLLBACK");
    await a.query("COMMIT");
    await b.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(b, f.projectId, { waitMs: 0 })).toEqual({ ok: true });
    expect(await decideMigrationFromLedger(b, f.projectId, candidateOf(1))).toMatchObject({ decision: "apply" });
    await b.query("ROLLBACK");
  });
});
