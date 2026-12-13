/**
 * Real-PostgreSQL tests of the migration gate pieces (ADR 0009, Block 2, requirements 1 and 5): the
 * session discipline, the pinned catalog post-check v1 and the ledger delta. Run with
 * `bun run test:pg migration-gate` (set `MANYFORGE_TEST_PG_MAJOR=16` or `17`). Not part of the default
 * `bun run test`.
 *
 * Everything under test runs on a really provisioned project, as the unprivileged managed `_app` login
 * on a trusted connection, inside a `BEGIN ISOLATION LEVEL READ COMMITTED` transaction that holds the
 * project lock, with tenant SQL applied through `manyforge.apply`: the state the future runner will hand
 * these functions. Cases that a migration written by an agent could produce are written as migrations.
 * State only an administrator can create (an extension, a foreign table, a role setting, a large object,
 * a tampered platform object, an extra schema) is seeded by the superuser **before** the migration
 * transaction begins; the superuser is never used to run the behaviour under test.
 *
 * `runGate` below is a *test-local* sequence in the order the runner is specified to follow; there is no
 * runner, route, SDK or MCP surface, and nothing here claims there is.
 *
 * What this does NOT show: that a runner calls any of it, anything about hostile tenant SQL or exploit
 * payloads, the server-side cost of the checks on a very large catalog or ledger, PostgreSQL versions
 * other than the major selected, or behaviour of a pool (requirement 3).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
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
import { runPostCheck, type PostCheckResult, type PostCheckViolation } from "../catalog-post-check";
import { captureLedgerBaseline, verifyLedgerDelta, type LedgerBaseline } from "../ledger-delta";
import { MAX_LEDGER_HISTORY, canonicalMigrationId, decideMigrationFromLedger, migrationChecksum } from "../migration-ledger";
import { deriveDataNames } from "../names";
import { acquireProjectTransactionLock, projectLockKey } from "../project-lock";
import { DATA_SCHEMA_VERSION, DataProvisioner } from "../provisioner";
import { DEFAULT_MIGRATION_LOCK_TIMEOUT_MS, DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS, restoreSessionDiscipline, verifyDisciplinedSession } from "../session-discipline";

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
  await endAll();
  await Promise.all(provisioners.map((p) => p.close()));
  storage.close();
});
async function endAll(): Promise<void> {
  const open = clients;
  clients = [];
  await Promise.all(open.map((c) => c.end().catch(() => {})));
}

type Fixture = { readonly projectId: string; readonly names: ReturnType<typeof deriveDataNames>; readonly app: string };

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

const urlFor = (base: string, database: string) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
};
/** The migration login, on a trusted connection. `_app` allows two connections per project. */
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
/** Fixture writes and catalog tampering only, never the behaviour under test. */
const superusers = new WeakMap<Fixture, Client>();
async function superuser(f: Fixture): Promise<Client> {
  const cached = superusers.get(f);
  if (cached !== undefined) return cached;
  const client = new Client({ connectionString: urlFor(SUPERUSER_URL as string, f.names.database) });
  client.on("error", () => {});
  await client.connect();
  clients.push(client);
  superusers.set(f, client);
  return client;
}

const BEGIN_RC = "BEGIN ISOLATION LEVEL READ COMMITTED";
async function lockedTransaction(c: Client, projectId: string): Promise<void> {
  await c.query(BEGIN_RC);
  expect(await acquireProjectTransactionLock(c, projectId, { waitMs: 0 })).toEqual({ ok: true });
}
/** Tenant SQL, exactly as the runner will run it. */
const applySql = (c: Client, sql: string) => c.query("SELECT manyforge.apply($1::text)", [sql]);

const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000);
const idOf = (i: number, name = "step") => canonicalMigrationId({ plannedAt: at(i), name });
const sqlOf = (i: number) => `create table public.t${String(i)} (id int);`;
const checksumOf = (i: number, sql = sqlOf(i)) => migrationChecksum(sql);

const OVERRIDE = "INSERT INTO manyforge.migrations (id, checksum, seq) OVERRIDING SYSTEM VALUE VALUES ($1::text, $2::bytea, $3::bigint)";
const insertRow = (c: Client, id: string, checksum: Buffer) =>
  c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1::text, $2::bytea)", [id, checksum]);

async function exists(f: Fixture, relation: string): Promise<boolean> {
  const su = await superuser(f);
  return (await su.query<{ r: string | null }>("SELECT pg_catalog.to_regclass($1::text)::text AS r", [relation])).rows[0]?.r !== null;
}
async function ledgerIds(f: Fixture): Promise<string[]> {
  const su = await superuser(f);
  return (await su.query<{ id: string }>("SELECT id FROM manyforge.migrations ORDER BY seq")).rows.map((r) => r.id);
}

/** The tenant SQL, then the session discipline and the post-check, in a locked transaction left open for the caller. */
async function tenantThenCheck(f: Fixture, app: Client, sql: string, options: { maxDatabaseBytes?: number } = {}): Promise<PostCheckResult> {
  await lockedTransaction(app, f.projectId);
  if (sql !== "") await applySql(app, sql);
  expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
  return runPostCheck(app, f.projectId, { schemaVersion: DATA_SCHEMA_VERSION, ...options });
}
const violationsOf = (result: PostCheckResult): readonly PostCheckViolation[] => {
  expect(result).toMatchObject({ ok: false, code: "post_check_violations" });
  return (result as { violations: readonly PostCheckViolation[] }).violations;
};

type GateOutcome =
  | { stage: "committed"; ledgerSize: number }
  | { stage: "baseline" | "decision" | "apply" | "discipline" | "post_check" | "insert" | "delta"; result: unknown };

/**
 * A test-local run of the specified sequence: lock, baseline, decision, tenant SQL, discipline,
 * post-check, the platform's own plain INSERT, delta, then COMMIT only if every step passed (else
 * ROLLBACK). `tweak` runs between the tenant SQL and the discipline, `insert` replaces the platform's
 * INSERT. Not a runner.
 */
async function runGate(
  f: Fixture,
  app: Client,
  args: { index: number; sql: string; tweak?: (c: Client) => Promise<void>; insert?: (c: Client, id: string, checksum: Buffer) => Promise<void>; maxDatabaseBytes?: number },
): Promise<GateOutcome> {
  const id = idOf(args.index);
  const checksum = checksumOf(args.index, args.sql);
  await lockedTransaction(app, f.projectId);
  const abort = async (outcome: GateOutcome): Promise<GateOutcome> => {
    await app.query("ROLLBACK");
    return outcome;
  };
  const baseline = await captureLedgerBaseline(app, f.projectId);
  if (!baseline.ok) return abort({ stage: "baseline", result: baseline });
  const decision = await decideMigrationFromLedger(app, f.projectId, { id, checksum });
  if (!decision.ok || decision.decision !== "apply") return abort({ stage: "decision", result: decision });
  try {
    await applySql(app, args.sql);
    if (args.tweak) await args.tweak(app);
  } catch (error) {
    await app.query("ROLLBACK");
    return { stage: "apply", result: (error as { code?: string }).code };
  }
  const discipline = await restoreSessionDiscipline(app, f.projectId);
  if (!discipline.ok) return abort({ stage: "discipline", result: discipline });
  const post = await runPostCheck(app, f.projectId, { schemaVersion: DATA_SCHEMA_VERSION, ...(args.maxDatabaseBytes === undefined ? {} : { maxDatabaseBytes: args.maxDatabaseBytes }) });
  if (!post.ok) return abort({ stage: "post_check", result: post });
  try {
    await (args.insert ?? ((c, i, s) => insertRow(c, i, s).then(() => undefined)))(app, id, checksum);
  } catch (error) {
    await app.query("ROLLBACK");
    return { stage: "insert", result: (error as { code?: string }).code };
  }
  const delta = await verifyLedgerDelta(app, f.projectId, (baseline as { baseline: LedgerBaseline }).baseline, { id, checksum });
  if (!delta.ok) return abort({ stage: "delta", result: delta });
  await app.query("COMMIT");
  return { stage: "committed", ledgerSize: delta.ledgerSize };
}

// ---------------------------------------------------------------------------------------------------

describe("session discipline on a real `_app` login", () => {
  test("restores the role and the search path a migration left behind, and proves the rest", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, "create table public.t (id int)");
    // A migration that changed the transaction's state: not vacuous, the state really is dirty.
    await app.query(`SET LOCAL ROLE ${f.names.anonRole}`);
    await app.query("SET search_path = public");
    await app.query("SET LOCAL search_path = public");
    expect((await app.query("SELECT current_user::text AS u, current_setting('search_path') AS p")).rows[0]).toEqual({ u: f.names.anonRole, p: "public" });

    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect((await app.query("SELECT current_user::text AS u, session_user::text AS s, current_setting('search_path') AS p, current_setting('transaction_isolation') AS i, current_setting('transaction_read_only') AS ro, current_database()::text AS d")).rows[0]).toEqual({
      u: f.names.appRole,
      s: f.names.appRole,
      p: "pg_catalog, pg_temp",
      i: "read committed",
      ro: "off",
      d: f.names.database,
    });
    expect(await verifyDisciplinedSession(app, f.projectId)).toEqual({ ok: true });
    await app.query("ROLLBACK");
  });

  test("SET CONSTRAINTS ALL IMMEDIATE: a satisfied deferred constraint passes, a violated one is deferred_constraint_violation (23503) and the transaction is aborted", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const schema = `create table public.p (id int primary key);
      create table public.c (id int primary key, p int references public.p (id) deferrable initially deferred);`;
    await lockedTransaction(app, f.projectId);
    await applySql(app, `${schema} insert into public.c values (1, 10); insert into public.p values (10);`);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    await app.query("ROLLBACK");

    await lockedTransaction(app, f.projectId);
    await applySql(app, `${schema} insert into public.c values (1, 10);`); // the parent never arrives; nothing has failed yet
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: false, code: "deferred_constraint_violation", errorCode: "23503" });
    await expect(app.query("SELECT 1")).rejects.toMatchObject({ code: "25P02" }); // aborted: only a rollback is left
    await app.query("ROLLBACK");
    expect(await exists(f, "public.c")).toBe(false);
  });

  test("a transaction made read-only, a REPEATABLE READ one, and one without the project lock are refused with their own codes", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);

    await lockedTransaction(app, f.projectId);
    await app.query("SET TRANSACTION READ ONLY");
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: false, code: "session_transaction_unsafe" });
    await app.query("ROLLBACK");

    await app.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: false, code: "session_transaction_unsafe" });
    await app.query("ROLLBACK");

    await app.query(BEGIN_RC); // no lock taken
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: false, code: "session_lock_not_held" });
    await app.query("ROLLBACK");
  });

  test("an administrator session is refused and nothing is run on it: a superuser that did SET ROLE _app keeps that role", async () => {
    const f = await provisionedProject();
    const su = await superuser(f);
    await su.query(BEGIN_RC);
    await su.query(`SET LOCAL ROLE ${f.names.appRole}`);
    const sent: string[] = [];
    const recording = { query: (sql: string, params?: unknown[]) => (sent.push(sql), su.query(sql, params)) } as unknown as Pick<Client, "query">;
    expect(await restoreSessionDiscipline(recording, f.projectId)).toEqual({ ok: false, code: "session_identity_mismatch" });
    expect(sent).toEqual(["SELECT session_user::pg_catalog.text AS session_role_name"]);
    expect((await su.query("SELECT current_user::text AS u")).rows[0]).toEqual({ u: f.names.appRole }); // RESET ROLE never ran
    await su.query("ROLLBACK");

    // The platform admin role of the provisioner is refused the same way.
    const admin = await openTrustedClient(urlFor(ADMIN_URL as string, f.names.database));
    clients.push(admin);
    const adminSent: string[] = [];
    const adminRecording = { query: (sql: string, params?: unknown[]) => (adminSent.push(sql), admin.query(sql, params)) } as unknown as Pick<Client, "query">;
    await admin.query(BEGIN_RC);
    expect(await restoreSessionDiscipline(adminRecording, f.projectId)).toEqual({ ok: false, code: "session_identity_mismatch" });
    expect(adminSent).toHaveLength(1);
    await admin.query("ROLLBACK");
  });

  test("the pinned path is the discipline's own work: an untrusted `_app` connection (role default search_path = public) is refused by the proof and accepted after the restore", async () => {
    const f = await provisionedProject();
    const app = await plainApp(f);
    await lockedTransaction(app, f.projectId);
    expect((await app.query("SHOW search_path")).rows[0]).toEqual({ search_path: "public" });
    expect(await verifyDisciplinedSession(app, f.projectId)).toEqual({ ok: false, code: "session_search_path_untrusted" });
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    await app.query("ROLLBACK");
  });

  test("KNOWN LIMIT: a session-level SET search_path in the tenant SQL survives a commit (SET LOCAL does not outlast the transaction); DISCARD ALL, the pool's job, removes it", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await app.query("SET search_path = public");
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect((await app.query("SHOW search_path")).rows[0]).toEqual({ search_path: "pg_catalog, pg_temp" }); // pinned inside the transaction
    await app.query("COMMIT");
    expect((await app.query("SHOW search_path")).rows[0]).toEqual({ search_path: "public" }); // the session-level value is back
    await app.query("DISCARD ALL");
    expect(((await app.query("SHOW search_path")).rows[0] as { search_path: string }).search_path.replace(/\s/g, "")).toBe("pg_catalog,pg_temp"); // the startup value
  });
});

describe("session discipline: deferred tenant code, timeouts and the lock proof", () => {
  const rlsOn = (t: string) => `alter table public.${t} enable row level security; alter table public.${t} force row level security;`;
  /**
   * An ordinary-looking fixture whose only purpose is to observe the trigger queue: the first constraint trigger
   * fires during SET CONSTRAINTS ALL IMMEDIATE, defers again, and writes to a table with a second constraint trigger.
   */
  const deferredFixture = `
    create table public.src (id int); create table public.q (id int); create table public.seen (n text);
    ${["src", "q", "seen"].map((t) => `${rlsOn(t)} create policy open_${t} on public.${t} using (true) with check (true);`).join("\n")}
    create function public.fire_late() returns trigger language plpgsql as $f$ begin insert into public.seen values ('late'); return null; end $f$;
    create function public.first_pass() returns trigger language plpgsql as $f$ begin set constraints all deferred; insert into public.q values (2); return null; end $f$;
    create constraint trigger ct_first after insert on public.src deferrable initially deferred for each row execute function public.first_pass();
    create constraint trigger ct_late after insert on public.q deferrable initially deferred for each row execute function public.fire_late();
    insert into public.src values (1);`;

  test("H1 OBSERVATION: a deferrable constraint trigger that re-defers leaves an event queued after the discipline step, and it runs at COMMIT (after every check)", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, deferredFixture);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    // The first trigger ran during SET CONSTRAINTS ALL IMMEDIATE (q has its row); the second one's event is still queued (seen is empty).
    expect((await app.query("SELECT (SELECT count(*) FROM public.q)::int AS q, (SELECT count(*) FROM public.seen)::int AS seen")).rows[0]).toEqual({ q: 1, seen: 0 });
    await app.query("COMMIT");
    expect((await (await superuser(f)).query("SELECT count(*)::int AS seen FROM public.seen")).rows[0]).toEqual({ seen: 1 });
  });

  test("H1 FIX: the post-check rejects every non-internal deferrable trigger, so that migration is refused and nothing is committed", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const result = await tenantThenCheck(f, app, deferredFixture);
    expect(violationsOf(result)).toEqual([
      { code: "deferrable_trigger_forbidden", object: "public.q.ct_late" },
      { code: "deferrable_trigger_forbidden", object: "public.src.ct_first" },
    ]);
    await app.query("ROLLBACK");
    expect(await exists(f, "public.seen")).toBe(false);
  });

  /**
   * The second route (H1-R): the foreign key's column type differs from the key's and is coerced through an
   * implicit cast whose function is the tenant's. The deferred check calls that function; the function re-defers
   * and writes to a table with another deferred foreign key (once, so it ends).
   */
  const castFixture = (withRls: boolean) => `
    create type public.code as enum ('a');
    create table public.pk (id int primary key);
    create table public.seen (n text);
    create function public.code_to_int(public.code) returns int language plpgsql as $f$
      begin
        set constraints all deferred;
        if (select count(*) from public.seen) = 0 then insert into public.child values ('a'); end if;
        insert into public.seen values ('x');
        return 1;
      end $f$;
    create cast (public.code as int) with function public.code_to_int(public.code) as implicit;
    create table public.child (c public.code references public.pk (id) deferrable initially deferred);
    ${withRls ? ["pk", "seen", "child"].map((t) => `${rlsOn(t)} create policy open_${t} on public.${t} using (true) with check (true);`).join("\n") : ""}
    insert into public.pk values (1);
    insert into public.child values ('a');`;

  test("H1-R OBSERVATION: a deferred foreign-key check that coerces through a tenant cast function runs that function during SET CONSTRAINTS and again at COMMIT", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, castFixture(false));
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    // Once during the discipline step; the event it queued for COMMIT has not run.
    expect((await app.query("SELECT count(*)::int AS seen FROM public.seen")).rows[0]).toEqual({ seen: 1 });
    await app.query("COMMIT");
    expect((await (await superuser(f)).query("SELECT count(*)::int AS seen FROM public.seen")).rows[0]).toEqual({ seen: 2 });
  });

  test("H1-R FIX: the post-check rejects the deferrable foreign key, the tenant cast and the coerced foreign key; nothing is committed", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const result = await tenantThenCheck(f, app, castFixture(true));
    expect(violationsOf(result)).toEqual([
      { code: "cast_function_forbidden", object: "public.code as integer" },
      { code: "deferrable_constraint_forbidden", object: "public.child.child_c_fkey" },
      { code: "foreign_key_coercion_forbidden", object: "public.child.child_c_fkey" },
    ]);
    await app.query("ROLLBACK");
    expect(await exists(f, "public.seen")).toBe(false);
  });

  test("the cast rule alone: a tenant cast over a tenant type is rejected even with no foreign key at all", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const result = await tenantThenCheck(f, app, "create type public.code as enum ('a'); create function public.c2i(public.code) returns int language sql as 'select 1'; create cast (public.code as int) with function public.c2i(public.code);");
    expect(violationsOf(result)).toEqual([{ code: "cast_function_forbidden", object: "public.code as integer" }]);
    await app.query("ROLLBACK");
  });

  /**
   * H2: the end state alone does not prove the trigger queue is empty. `ALTER CONSTRAINT ... NOT DEFERRABLE` is not blocked
   * by an event queued on the *referenced* table, so a foreign key can be deferrable while an event is queued and
   * not deferrable afterwards; and tenant code that runs during SET CONSTRAINTS can do the same dance on another
   * table, leaving an event queued for COMMIT with no deferrable constraint, no deferrable trigger and no cast left.
   */
  const plainFixture = `
    create table public.pk (id int primary key);
    create table public.child (c int constraint child_fk references public.pk (id));
    insert into public.pk values (1), (2);
    insert into public.child values (1);
    alter table public.child alter constraint child_fk deferrable initially deferred;
    delete from public.pk where id = 1;`; // queues a deferred NO ACTION event on the referenced table (a row still references it)

  test("H2 STEP 2 OBSERVATION: ALTER CONSTRAINT ... NOT DEFERRABLE succeeds while an event is queued on the referenced table, and the event stays queued", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, plainFixture);
    await applySql(app, "alter table public.child alter constraint child_fk not deferrable"); // not refused
    expect((await app.query("SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = 'child_fk'")).rows).toEqual([{ condeferrable: false, condeferred: false }]);
    // The queued event still fires as a deferred one: the check it runs fails (a row references the deleted key).
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: false, code: "deferred_constraint_violation", errorCode: "23503" });
    await app.query("ROLLBACK");
  });

  /** A tenant cast function that counts its calls, reached by the pk-side check of a coerced foreign key. */
  const countingCast = `
    create type public.code as enum ('a');
    create table public.seen (n text);
    create table public.pk (id int primary key);
    create function public.code_to_int(public.code) returns int language plpgsql as $f$ begin insert into public.seen values ('x'); return 1; end $f$;
    create cast (public.code as int) with function public.code_to_int(public.code) as implicit;
    create table public.child (c public.code constraint child_fk references public.pk (id));
    insert into public.pk values (1), (2), (3);
    insert into public.child values ('a');
    delete from public.pk where id = 3;`; // an immediate delete: builds and caches the pk-side check plan

  test("H2 STEP 5 OBSERVATION: with the plan re-cached after the ALTER, the queued event still calls the tenant function after DROP CAST, but during the discipline step, not at COMMIT", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const count = async () => (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM public.seen")).rows[0]?.n;
    await lockedTransaction(app, f.projectId);
    await applySql(app, countingCast);
    await applySql(app, "alter table public.child alter constraint child_fk deferrable initially deferred; delete from public.pk where id = 2;"); // queued on the referenced table
    await applySql(app, "alter table public.child alter constraint child_fk not deferrable"); // not refused; it also invalidates the cached plan
    await applySql(app, "insert into public.pk values (7); delete from public.pk where id = 7;"); // re-caches the plan while the cast still exists
    await applySql(app, "drop cast (public.code as int)");
    const afterTenantSql = await count();
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true }); // the queued event ran here, through the cached plan
    const afterDiscipline = await count();
    expect(afterDiscipline).toBe((afterTenantSql as number) + 1);
    await app.query("COMMIT");
    expect((await (await superuser(f)).query("SELECT count(*)::int AS n FROM public.seen")).rows[0]).toEqual({ n: afterDiscipline }); // nothing left for COMMIT
  });

  /**
   * The full route. The function (called by the check that SET CONSTRAINTS fires, through a cached plan) makes another
   * foreign key deferrable, defers, queues an event on that key's referenced table, makes the key NOT DEFERRABLE
   * again, re-caches its plan and drops the cast. At COMMIT the queued event calls the function once more.
   */
  const h2Fixture = (withRls: boolean) => `
    create type public.code as enum ('a');
    create table public.seen (n text);
    create table public.pk1 (id int primary key); create table public.pk2 (id int primary key);
    create function public.code_to_int(public.code) returns int language plpgsql as $f$
    begin
      insert into public.seen values ('call');
      if current_setting('x.armed', true) = 'on' then
        perform set_config('x.armed', 'off', true);
        execute 'alter table public.child2 alter constraint child2_fk deferrable initially deferred';
        execute 'set constraints all deferred';
        execute 'delete from public.pk2 where id = 2';
        execute 'alter table public.child2 alter constraint child2_fk not deferrable';
        execute 'insert into public.pk2 values (9)';
        execute 'delete from public.pk2 where id = 9';
        execute 'drop cast (public.code as int)';
      end if;
      return 1;
    end $f$;
    create cast (public.code as int) with function public.code_to_int(public.code) as implicit;
    create table public.child1 (c public.code constraint child1_fk references public.pk1 (id));
    create table public.child2 (c public.code constraint child2_fk references public.pk2 (id));
    ${withRls ? ["seen", "pk1", "pk2", "child1", "child2"].map((t) => `${rlsOn(t)} create policy open_${t} on public.${t} using (true) with check (true);`).join("\n") : ""}
    insert into public.pk1 values (1), (2), (3); insert into public.pk2 values (1), (2);
    insert into public.child1 values ('a'); insert into public.child2 values ('a');
    delete from public.pk1 where id = 3;
    alter table public.child1 alter constraint child1_fk deferrable initially deferred;
    delete from public.pk1 where id = 2;
    alter table public.child1 alter constraint child1_fk not deferrable;
    insert into public.pk1 values (8); delete from public.pk1 where id = 8;
    select set_config('x.armed', 'on', true);`;

  test("H2 OBSERVATION: tenant code runs at COMMIT although the end state has no cast, no deferrable constraint and no deferrable trigger", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, h2Fixture(false));
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    const afterDiscipline = (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM public.seen")).rows[0]?.n as number;
    // The end state the existing rules look at is clean.
    expect((await app.query("SELECT (SELECT count(*) FROM pg_cast c JOIN pg_proc p ON p.oid = c.castfunc WHERE p.proname = 'code_to_int')::int AS casts, (SELECT count(*) FROM pg_constraint WHERE condeferrable)::int AS deferrable, (SELECT count(*) FROM pg_trigger WHERE tgdeferrable AND NOT tgisinternal)::int AS triggers")).rows[0]).toEqual({ casts: 0, deferrable: 0, triggers: 0 });
    await app.query("COMMIT");
    expect((await (await superuser(f)).query("SELECT count(*)::int AS n FROM public.seen")).rows[0]).toEqual({ n: afterDiscipline + 1 });
  });

  test("H2 FIX: the end-state rule rejects both coerced foreign keys, although the cast, deferral and trigger rules have nothing left to see; nothing is committed", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const result = await tenantThenCheck(f, app, h2Fixture(true));
    expect(violationsOf(result)).toEqual([
      { code: "foreign_key_coercion_forbidden", object: "public.child1.child1_fk" },
      { code: "foreign_key_coercion_forbidden", object: "public.child2.child2_fk" },
    ]);
    await app.query("ROLLBACK");
    expect(await exists(f, "public.seen")).toBe(false);
  });

  /**
   * H3: the H2 route with no cast and no coercion at all. The tenant function sits in a stored expression the PLANNER
   * evaluates. It is IMMUTABLE (so it may be constant-folded) and calls a volatile function that does the work, because
   * an IMMUTABLE function may not run DDL itself. The re-planned deferred foreign-key check calls it during the discipline
   * step (armed once), where it repeats the H2 dance on another key; the event it leaves queued is planned again at COMMIT.
   */
  const h3Fixture = (kind: "statistics" | "index", withRls: boolean) => {
    const make = (t: string) => (kind === "index" ? `create index ${t}_x on public.${t} ((c + public.imm(1)));` : `create statistics public.${t}_s on (c + public.imm(1)) from public.${t};`);
    const touch = (t: string) => (kind === "index" ? `alter index public.${t}_x set (fillfactor = 70)` : "select 1");
    return `
      create table public.seen (n text);
      create function public.log_call() returns int language plpgsql as $f$ begin insert into public.seen values ('call'); return 1; end $f$;
      create function public.dance() returns int language plpgsql as $f$
      begin
        perform set_config('x.armed', 'off', true);
        execute 'alter table public.child2 alter constraint child2_fk deferrable initially deferred';
        execute 'set constraints all deferred';
        execute 'delete from public.pk2 where id = 2';
        execute 'alter table public.child2 alter constraint child2_fk not deferrable';
        execute '${touch("child2")}';
        return 1;
      end $f$;
      create function public.imm(int) returns int language plpgsql immutable as $f$
      begin
        perform public.log_call();
        if current_setting('x.armed', true) = 'on' then perform public.dance(); end if;
        return $1;
      end $f$;
      create table public.pk1 (id int primary key); create table public.pk2 (id int primary key);
      create table public.child1 (c int constraint child1_fk references public.pk1 (id));
      create table public.child2 (c int constraint child2_fk references public.pk2 (id));
      ${withRls ? ["seen", "pk1", "pk2", "child1", "child2"].map((t) => `${rlsOn(t)} create policy open_${t} on public.${t} using (true) with check (true);`).join("\n") : ""}
      insert into public.pk1 values (1), (2); insert into public.pk2 values (1), (2);
      insert into public.child1 values (1); insert into public.child2 values (1);
      ${make("child1")} ${make("child2")}
      analyze public.child1; analyze public.child2;
      alter table public.child1 alter constraint child1_fk deferrable initially deferred;
      delete from public.pk1 where id = 2;
      alter table public.child1 alter constraint child1_fk not deferrable;
      ${touch("child1")};
      select set_config('x.armed', 'on', true);`;
  };
  const seenCount = async (c: Client) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM public.seen")).rows[0]?.n as number;
  const cleanEndState = async (c: Client) =>
    (await c.query("SELECT (SELECT count(*) FROM pg_cast ca JOIN pg_proc p ON p.oid = ca.castfunc WHERE p.pronamespace = 'public'::regnamespace)::int AS casts, (SELECT count(*) FROM pg_constraint WHERE condeferrable)::int AS deferrable, (SELECT count(*) FROM pg_trigger WHERE tgdeferrable AND NOT tgisinternal)::int AS triggers")).rows[0];

  test("H3 OBSERVATION (statistics expression): the planner calls the tenant function while re-planning the deferred check, and again at COMMIT, with a clean-looking end state", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, h3Fixture("statistics", false));
    const afterTenantSql = await seenCount(app);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    const afterDiscipline = await seenCount(app);
    expect(afterDiscipline).toBe(afterTenantSql + 1); // called during the discipline step (armed once)
    expect(await cleanEndState(app)).toEqual({ casts: 0, deferrable: 0, triggers: 0 });
    await app.query("COMMIT");
    expect(await seenCount(await superuser(f))).toBe(afterDiscipline + 1); // and once more at COMMIT
  });

  test("H3 OBSERVATION (index expression): NOT a route in this backend: no call during the discipline step or at COMMIT (the folded expression is cached with the index)", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(app, h3Fixture("index", false));
    const afterTenantSql = await seenCount(app);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect(await seenCount(app)).toBe(afterTenantSql);
    await app.query("COMMIT");
    expect(await seenCount(await superuser(f))).toBe(afterTenantSql);
  });

  test("H3 FIX: the post-check rejects the statistics expression and the index expression that call a tenant function; nothing is committed", async () => {
    for (const [kind, expected] of [
      ["statistics", ["statistics public.child1.child1_s", "statistics public.child2.child2_s"]],
      ["index", ["index public.child1.child1_x", "index public.child2.child2_x"]],
    ] as const) {
      const f = await provisionedProject();
      const app = await trustedApp(f);
      const result = await tenantThenCheck(f, app, h3Fixture(kind, true));
      expect({ kind, violations: violationsOf(result) }).toEqual({ kind, violations: expected.map((object) => ({ code: "tenant_function_dependency_forbidden", object })) });
      await app.query("ROLLBACK");
      expect(await exists(f, "public.seen")).toBe(false);
      await endAll();
    }
  }, 120_000);

  test("constraint_exclusion is pinned off: after a tenant sets it to `on` the planner evaluates a CHECK's tenant function, and after the discipline it does not (and a changed value is caught)", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(
      app,
      `create table public.seen (n text);
       create function public.log_call() returns int language plpgsql as $f$ begin insert into public.seen values ('call'); return 1; end $f$;
       create function public.imm(int) returns int language plpgsql immutable as $f$ begin perform public.log_call(); return $1; end $f$;
       create table public.ck (c int, constraint ck_c check (c + public.imm(1) > 0));
       create table public.ck1 () inherits (public.ck);`,
    );
    const calls = async (sql: string) => {
      const before = await seenCount(app);
      await app.query(sql);
      return (await seenCount(app)) - before;
    };
    await app.query("SET LOCAL constraint_exclusion = on");
    expect(await calls("EXPLAIN SELECT * FROM public.ck WHERE c = 1")).toBeGreaterThan(0); // not vacuous: the planner does call it
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    const setting = async () => (await app.query("SELECT setting FROM pg_settings WHERE name = 'constraint_exclusion'")).rows[0];
    expect(await setting()).toEqual({ setting: "off" });
    expect(await calls("EXPLAIN SELECT * FROM public.ck WHERE c = 1")).toBe(0);
    await app.query("SET LOCAL constraint_exclusion = on");
    expect(await verifyDisciplinedSession(app, f.projectId, { statementTimeoutMs: DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS, lockTimeoutMs: DEFAULT_MIGRATION_LOCK_TIMEOUT_MS })).toEqual({ ok: false, code: "session_planner_setting_mismatch" });
    await app.query("ROLLBACK");
  });

  test("D1: step 1 (SET CONSTRAINTS ALL IMMEDIATE) runs under the pinned timeout even when the tenant set statement_timeout to 0", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await applySql(
      app,
      `create table public.s (id int);
       create function public.slow() returns trigger language plpgsql as $f$ begin perform pg_sleep(3); return null; end $f$;
       create constraint trigger slow_ct after insert on public.s deferrable initially deferred for each row execute function public.slow();
       insert into public.s values (1);`,
    );
    await app.query("SET LOCAL statement_timeout = 0");
    await app.query("SET LOCAL lock_timeout = 0");
    const started = performance.now();
    expect(await restoreSessionDiscipline(app, f.projectId, { statementTimeoutMs: 300, lockTimeoutMs: 100 })).toEqual({ ok: false, code: "session_statement_failed", errorCode: "57014" });
    expect(performance.now() - started).toBeLessThan(2_500); // cancelled at about 300 ms, not after the 3 s sleep
    await app.query("ROLLBACK");
    expect(await exists(f, "public.s")).toBe(false);
  });

  test("timeouts a migration left behind (0 = no limit, or anything else) are re-pinned and verified; the pinned limit is really enforced", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const ms = async () =>
      (await app.query("SELECT name, setting FROM pg_settings WHERE name IN ('statement_timeout', 'lock_timeout') ORDER BY name")).rows as Array<{ name: string; setting: string }>;

    await lockedTransaction(app, f.projectId);
    await app.query("SET LOCAL statement_timeout = 0");
    await app.query("SET LOCAL lock_timeout = '1h'");
    expect(await ms()).toEqual([{ name: "lock_timeout", setting: "3600000" }, { name: "statement_timeout", setting: "0" }]);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect(await ms()).toEqual([
      { name: "lock_timeout", setting: String(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS) },
      { name: "statement_timeout", setting: String(DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS) },
    ]);
    await app.query("ROLLBACK");

    // The caller's own bounds, and they bite.
    await lockedTransaction(app, f.projectId);
    await app.query("SET LOCAL statement_timeout = 0");
    expect(await restoreSessionDiscipline(app, f.projectId, { statementTimeoutMs: 250, lockTimeoutMs: 100 })).toEqual({ ok: true });
    expect(await ms()).toEqual([{ name: "lock_timeout", setting: "100" }, { name: "statement_timeout", setting: "250" }]);
    await expect(app.query("SELECT pg_sleep(3)")).rejects.toMatchObject({ code: "57014" });
    await app.query("ROLLBACK");

    // A timeout changed after the restore is caught by a verification that names the expected values.
    await lockedTransaction(app, f.projectId);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    const expected = { statementTimeoutMs: DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS, lockTimeoutMs: DEFAULT_MIGRATION_LOCK_TIMEOUT_MS };
    expect(await verifyDisciplinedSession(app, f.projectId, expected)).toEqual({ ok: true });
    await app.query("SET LOCAL statement_timeout = 0");
    expect(await verifyDisciplinedSession(app, f.projectId, expected)).toEqual({ ok: false, code: "session_timeout_mismatch" });
    expect(await verifyDisciplinedSession(app, f.projectId)).toEqual({ ok: true }); // without expected values the timeouts are not judged
    await app.query("ROLLBACK");
  });

  test("L3: a shared advisory lock on the project's key (any session may take one) is not the project lock", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const { namespace, key } = projectLockKey(f.projectId);
    await app.query(BEGIN_RC);
    await app.query("SELECT pg_catalog.pg_advisory_xact_lock_shared($1::int4, $2::int4)", [namespace, key]);
    expect((await app.query("SELECT mode FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'")).rows).toEqual([{ mode: "ShareLock" }]);
    expect(await verifyDisciplinedSession(app, f.projectId)).toEqual({ ok: false, code: "session_lock_not_held" });
    expect(await decideMigrationFromLedger(app, f.projectId, { id: idOf(1), checksum: checksumOf(1) })).toEqual({ ok: false, code: "ledger_precondition_failed" });
    expect(await runPostCheck(app, f.projectId, { schemaVersion: 1 })).toEqual({ ok: false, code: "post_check_precondition_failed" });
    expect(await captureLedgerBaseline(app, f.projectId)).toEqual({ ok: false, code: "ledger_delta_precondition_failed" });
    // The real lock, taken in the same transaction, is accepted by every one of them.
    expect(await acquireProjectTransactionLock(app, f.projectId, { waitMs: 0 })).toEqual({ ok: true });
    expect(await verifyDisciplinedSession(app, f.projectId)).toEqual({ ok: true });
    expect(await decideMigrationFromLedger(app, f.projectId, { id: idOf(1), checksum: checksumOf(1) })).toMatchObject({ ok: true, decision: "apply" });
    await app.query("ROLLBACK");
  });

  test("L4: the baseline is read on a trusted, pinned connection only: an untrusted one is refused after a single statement", async () => {
    const f = await provisionedProject();
    const plain = await plainApp(f);
    await lockedTransaction(plain, f.projectId);
    const sent: string[] = [];
    const recording = { query: (sql: string, params?: unknown[]) => (sent.push(sql), plain.query(sql, params)) } as unknown as Pick<Client, "query">;
    expect(await captureLedgerBaseline(recording, f.projectId)).toEqual({ ok: false, code: "ledger_delta_precondition_failed" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("current_setting('search_path')");
    await plain.query("ROLLBACK");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("catalog post-check v1: what passes", () => {
  test("a freshly provisioned project passes, read-only: no transaction id is assigned and the answer names the version", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect(await runPostCheck(app, f.projectId, { schemaVersion: DATA_SCHEMA_VERSION })).toEqual({ ok: true, schemaVersion: 1 });
    expect((await app.query("SELECT pg_catalog.pg_current_xact_id_if_assigned()::text AS xid")).rows[0]).toEqual({ xid: null });
    await app.query("ROLLBACK");
  });

  test("an ordinary, well-formed migration passes: RLS forced, policies, FKs, indexes, identity and serial columns, a security_invoker view, a trigger, a function with its own search_path, explicit DML and sequence grants, and a REVOKE of PUBLIC EXECUTE", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const { userRole: user, anonRole: anon } = f.names;
    const result = await tenantThenCheck(
      f,
      app,
      `create type public.status as enum ('open', 'done');
       create table public.todos (
         id bigint generated always as identity primary key,
         user_id text not null default auth.uid(),
         title text not null,
         status public.status not null default 'open');
       create table public.tags (id serial primary key, todo_id bigint references public.todos (id) on delete cascade, label text not null);
       create index todos_user_idx on public.todos (user_id);
       alter table public.todos enable row level security;
       alter table public.todos force row level security;
       alter table public.tags enable row level security;
       alter table public.tags force row level security;
       create policy todos_owner on public.todos for all to ${user} using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
       create policy tags_read on public.tags for select to ${anon}, ${user} using (true);
       grant select on public.todos to ${anon};
       create view public.open_todos with (security_invoker = true) as select id, title from public.todos where status = 'open';
       grant select on public.open_todos to ${user};
       create function public.touch() returns trigger language plpgsql set search_path = pg_catalog as $f$ begin return new; end $f$;
       create trigger todos_touch before update on public.todos for each row execute function public.touch();
       revoke execute on function public.touch() from public;
       grant execute on function public.touch() to ${user};
       create function public.now_utc() returns timestamptz language sql stable as $f$ select now() $f$;
       create sequence public.counter;
       grant usage, select on sequence public.counter to ${user};
       create domain public.shortname as text check (length(value) < 40);
       comment on table public.todos is 'owner-scoped';`,
    );
    expect(result).toEqual({ ok: true, schemaVersion: 1 });
    await app.query("ROLLBACK");
  });
});

describe("catalog post-check v1: violations found in an ordinary migration", () => {
  const rls = (t: string) => `alter table public.${t} enable row level security; alter table public.${t} force row level security;`;
  const cases: Array<{ name: string; sql: (n: Fixture["names"]) => string; expected: (n: Fixture["names"]) => PostCheckViolation[] }> = [
    { name: "a table without RLS", sql: () => "create table public.a (id int)", expected: () => [{ code: "rls_not_enabled", object: "public.a" }] },
    {
      name: "RLS enabled but not forced",
      sql: () => "create table public.a (id int); alter table public.a enable row level security;",
      expected: () => [{ code: "rls_not_forced", object: "public.a" }],
    },
    {
      name: "a partitioned table and its partition, neither with RLS",
      sql: () => "create table public.p (id int) partition by range (id); create table public.p1 partition of public.p for values from (0) to (10);",
      expected: () => [
        { code: "rls_not_enabled", object: "public.p" },
        { code: "rls_not_enabled", object: "public.p1" },
      ],
    },
    { name: "a materialized view", sql: () => "create materialized view public.m as select 1 as x", expected: () => [{ code: "relation_kind_forbidden", object: "public.m" }] },
    {
      name: "views without security_invoker (absent, false)",
      sql: () => "create view public.v1 as select 1 as x; create view public.v2 with (security_invoker = false) as select 1 as x; create view public.v3 with (security_invoker = on) as select 1 as x;",
      expected: () => [
        { code: "view_not_security_invoker", object: "public.v1" },
        { code: "view_not_security_invoker", object: "public.v2" },
      ],
    },
    {
      name: "a SECURITY DEFINER function",
      sql: () => "create function public.f() returns int language sql security definer as 'select 1'",
      expected: () => [{ code: "security_definer_forbidden", object: "public.f()" }],
    },
    {
      name: "a function that carries a setting other than search_path",
      sql: () => "create function public.f(a int, b text) returns int language sql set work_mem = '1MB' as 'select 1'",
      expected: () => [{ code: "function_setting_forbidden", object: "public.f(a integer, b text)" }],
    },
    {
      name: "a rule on a table",
      sql: () => `create table public.a (id int); ${rls("a")} create rule r1 as on insert to public.a do instead nothing;`,
      expected: () => [{ code: "rule_forbidden", object: "public.a" }],
    },
    {
      name: "TRUNCATE, grant option and PUBLIC on tables; UPDATE on a sequence",
      sql: (n) => `create table public.a (id serial); ${rls("a")}
        create table public.b (id int); ${rls("b")}
        create table public.c (id int); ${rls("c")}
        create table public.d (id int); ${rls("d")}
        grant truncate on public.a to ${n.userRole};
        grant select on public.b to public;
        grant select on public.c to ${n.userRole} with grant option;
        grant references on public.d to ${n.anonRole};
        grant update on sequence public.a_id_seq to ${n.userRole};`,
      expected: () => [
        { code: "acl_forbidden", object: "public.a" },
        { code: "acl_forbidden", object: "public.a_id_seq" },
        { code: "acl_forbidden", object: "public.b" },
        { code: "acl_forbidden", object: "public.c" },
        { code: "acl_forbidden", object: "public.d" },
      ],
    },
    {
      name: "the request authenticator `_rt` on a table, a function and a type",
      sql: (n) => `create table public.a (id int); ${rls("a")}
        create function public.f() returns int language sql as 'select 1';
        create type public.e as enum ('x');
        grant select on public.a to ${n.runtimeRole};
        grant execute on function public.f() to ${n.runtimeRole};
        grant usage on type public.e to ${n.runtimeRole};`,
      expected: () => [
        { code: "acl_forbidden", object: "public.a" },
        { code: "acl_forbidden", object: "public.e" },
        { code: "acl_forbidden", object: "public.f()" },
      ],
    },
    {
      name: "a column-level grant to PUBLIC",
      sql: () => `create table public.a (id int, secret text); ${rls("a")} grant select (secret) on public.a to public;`,
      expected: () => [{ code: "column_acl_forbidden", object: "public.a.secret" }],
    },
    {
      name: "a rule on a view (the view's own _RETURN is fine)",
      sql: () => "create view public.v with (security_invoker = true) as select 1 as x; create rule r2 as on update to public.v do instead nothing;",
      expected: () => [{ code: "rule_forbidden", object: "public.v" }],
    },
    {
      name: "a column-level REFERENCES grant",
      sql: (n) => `create table public.a (id int, c text); ${rls("a")} grant references (c) on public.a to ${n.userRole};`,
      expected: () => [{ code: "column_acl_forbidden", object: "public.a.c" }],
    },
    {
      name: "a default privilege on functions for `_rt`",
      sql: (n) => `alter default privileges for role ${n.appRole} in schema public grant execute on functions to ${n.runtimeRole};`,
      expected: (n) => [{ code: "default_acl_forbidden", object: `${n.appRole} in public` }],
    },
    {
      name: "deferrable constraints: foreign key, unique and primary key, including DEFERRABLE INITIALLY IMMEDIATE",
      sql: () => `create table public.p (id int primary key); ${rls("p")}
        create table public.d (id int primary key deferrable initially immediate); ${rls("d")}
        create table public.c (id int, p int constraint c_p_fk references public.p (id) deferrable initially deferred); ${rls("c")}
        create table public.u (id int, constraint u_id unique (id) deferrable); ${rls("u")}
        create table public.ok (id int primary key, p int references public.p (id), unique (p)); ${rls("ok")}`,
      expected: () => [
        { code: "deferrable_constraint_forbidden", object: "public.c.c_p_fk" },
        { code: "deferrable_constraint_forbidden", object: "public.d.d_pkey" },
        { code: "deferrable_constraint_forbidden", object: "public.u.u_id" },
      ],
    },
    {
      name: "foreign keys that need a coercion: varchar to text, text to varchar, and (documented over-rejection) varchar to varchar and enum to the same enum",
      sql: () => `create table public.pt (id text primary key); ${rls("pt")}
        create table public.pv (id varchar primary key); ${rls("pv")}
        create type public.e as enum ('a'); create table public.pe (id public.e primary key); ${rls("pe")}
        create table public.c1 (p varchar references public.pt (id)); ${rls("c1")}
        create table public.c2 (p text references public.pv (id)); ${rls("c2")}
        create table public.c3 (p varchar references public.pv (id)); ${rls("c3")}
        create table public.c4 (p public.e references public.pe (id)); ${rls("c4")}`,
      expected: () => [
        { code: "foreign_key_coercion_forbidden", object: "public.c1.c1_p_fkey" },
        { code: "foreign_key_coercion_forbidden", object: "public.c2.c2_p_fkey" },
        { code: "foreign_key_coercion_forbidden", object: "public.c3.c3_p_fkey" },
        { code: "foreign_key_coercion_forbidden", object: "public.c4.c4_p_fkey" },
      ],
    },
    {
      name: "a coerced foreign key whose cast was dropped afterwards (the H2 end state): only the coercion rule sees it",
      sql: () => `create type public.code as enum ('a'); create function public.f(public.code) returns int language sql as 'select 1';
        create cast (public.code as int) with function public.f(public.code) as implicit;
        create table public.p (id int primary key); ${rls("p")} create table public.c (p public.code references public.p (id)); ${rls("c")}
        drop cast (public.code as int);`,
      expected: () => [{ code: "foreign_key_coercion_forbidden", object: "public.c.c_p_fkey" }],
    },
    {
      name: "tenant functions in stored expressions: default, generated column, CHECK, index expression and predicate, partition key, statistics",
      sql: () => `create function public.imm(int) returns int language sql immutable as 'select $1';
        create table public.t (id int, c int default public.imm(1), g int generated always as (c + public.imm(2)) stored, constraint t_chk check (c + public.imm(3) > -1)); ${rls("t")}
        create index t_ix on public.t ((c + public.imm(4)));
        create index t_ip on public.t (c) where c > public.imm(5);
        create statistics public.t_s on (c + public.imm(6)) from public.t;
        create table public.pt (c int) partition by range ((c + public.imm(7))); ${rls("pt")}`,
      expected: () =>
        ["check public.t.t_chk", "default public.t.c", "generated column public.t.g", "index public.t.t_ip", "index public.t.t_ix", "partition key public.pt", "statistics public.t.t_s"].map((object) => ({
          code: "tenant_function_dependency_forbidden" as const,
          object,
        })),
    },
    {
      name: "a default that uses a tenant operator implemented by a tenant function",
      sql: () => `create function public.addimm(int, int) returns int language sql immutable as 'select $1 + $2';
        create operator public.~+~ (leftarg = int, rightarg = int, function = public.addimm);
        create table public.op (c int default (1 operator(public.~+~) 2)); ${rls("op")}`,
      expected: () => [{ code: "tenant_function_dependency_forbidden", object: "default public.op.c" }],
    },
    {
      name: "a tenant cast over a tenant type",
      sql: () => "create type public.code as enum ('a'); create function public.c2i(public.code) returns int language sql as 'select 1'; create cast (public.code as int) with function public.c2i(public.code) as assignment;",
      expected: () => [{ code: "cast_function_forbidden", object: "public.code as integer" }],
    },
    {
      name: "a default privilege that would hand out TRUNCATE",
      sql: (n) => `alter default privileges for role ${n.appRole} in schema public grant truncate on tables to ${n.userRole};`,
      expected: (n) => [{ code: "default_acl_forbidden", object: `${n.appRole} in public` }],
    },
  ];

  for (const c of cases) {
    test(`${c.name}: exactly the expected violations, and rolling back leaves nothing committed`, async () => {
      const f = await provisionedProject();
      const app = await trustedApp(f);
      const result = await tenantThenCheck(f, app, c.sql(f.names));
      expect(violationsOf(result)).toEqual(c.expected(f.names));
      expect(result).toMatchObject({ truncated: false });
      await app.query("ROLLBACK");
      for (const relation of ["public.a", "public.m", "public.v1", "public.p"]) expect({ relation, exists: await exists(f, relation) }).toEqual({ relation, exists: false });
    }, 60_000);
  }

  test("the permitted forms of those same features pass: PUBLIC EXECUTE by default, REVOKE then GRANT to a request role, DML and sequence privileges, security_invoker on", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const { userRole: user, anonRole: anon, appRole: appRole } = f.names;
    const result = await tenantThenCheck(
      f,
      app,
      `create table public.a (id serial primary key, c text); ${rls("a")}
       grant select, insert, update, delete on public.a to ${user}, ${anon}, ${appRole};
       grant usage, select on sequence public.a_id_seq to ${user};
       create function public.open_fn() returns int language sql as 'select 1';
       create function public.closed_fn() returns int language sql as 'select 1';
       revoke execute on function public.closed_fn() from public;
       grant execute on function public.closed_fn() to ${user};
       grant select (c) on public.a to ${user};
       create view public.v with (security_invoker = true) as select id from public.a;
       alter default privileges for role ${appRole} in schema public grant select on tables to ${user};
       create table public.bi_t (id int default extract(year from now())::int, h int generated always as (abs(id)) stored, s text default auth.uid(), constraint bi_chk check (id > 0)); ${rls("bi_t")}
       create index bi_ix on public.bi_t ((id + 1)) where id > 0;
       create index bi_lower on public.bi_t (lower(s));
       create statistics public.bi_s on (id + 1) from public.bi_t;
       create table public.bi_pt (c int) partition by range ((abs(c))); ${rls("bi_pt")}
       create operator public.~+~ (leftarg = int, rightarg = int, function = int4pl);
       create table public.bi_op (c int default (1 operator(public.~+~) 2)); ${rls("bi_op")}
       create table public.k_int (id int primary key); ${rls("k_int")}
       create table public.k_text (id text primary key); ${rls("k_text")}
       create table public.k_uuid (a uuid, b int, primary key (a, b)); ${rls("k_uuid")}
       create domain public.email as text;
       create table public.f_int (p int references public.k_int (id)); ${rls("f_int")}
       create table public.f_small (p smallint references public.k_int (id)); ${rls("f_small")}
       create table public.f_big (p bigint references public.k_int (id)); ${rls("f_big")}
       create table public.f_text (p text references public.k_text (id)); ${rls("f_text")}
       create table public.f_dom (p public.email references public.k_text (id)); ${rls("f_dom")}
       create table public.f_uuid (x uuid, y int, foreign key (x, y) references public.k_uuid (a, b)); ${rls("f_uuid")}
       alter default privileges for role ${appRole} in schema public grant execute on functions to ${user};
       alter default privileges for role ${appRole} in schema public revoke execute on functions from public;`,
    );
    expect(result).toEqual({ ok: true, schemaVersion: 1 });
    await app.query("ROLLBACK");
  });

  test("more than 20 violations: the 20 smallest come back whatever the creation order, and truncated is true", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    // Created from the largest name down, so the catalog's physical order is the opposite of the sort order.
    const tables = Array.from({ length: 25 }, (_, i) => `create table public.t${String(24 - i).padStart(2, "0")} (id int);`).join("\n");
    const first = await tenantThenCheck(f, app, tables);
    expect(first).toMatchObject({ ok: false, code: "post_check_violations", truncated: true });
    const violations = violationsOf(first);
    expect(violations).toHaveLength(20);
    expect(violations.map((v) => v.object)).toEqual(Array.from({ length: 20 }, (_, i) => `public.t${String(i).padStart(2, "0")}`));
    // Asking again in the same transaction gives the same 20.
    expect(await runPostCheck(app, f.projectId, { schemaVersion: 1 })).toEqual(first);
    await app.query("ROLLBACK");
  });

  test("exactly 20 violations is not truncated; 21 is", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const make = (n: number) => Array.from({ length: n }, (_, i) => `create table public.t${String(n - i).padStart(2, "0")} (id int);`).join("\n");
    const exactly = await tenantThenCheck(f, app, make(20));
    expect(exactly).toMatchObject({ ok: false, truncated: false });
    expect(violationsOf(exactly)).toHaveLength(20);
    await app.query("ROLLBACK");
    const over = await tenantThenCheck(f, app, make(21));
    expect(over).toMatchObject({ ok: false, truncated: true });
    expect(violationsOf(over)).toHaveLength(20);
    await app.query("ROLLBACK");
  });

  test("a quota below the database's size is database_size_exceeded; the default (1 GiB) passes", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const result = await tenantThenCheck(f, app, "", { maxDatabaseBytes: 1_000 });
    expect(violationsOf(result)).toEqual([{ code: "database_size_exceeded" }]);
    expect(await runPostCheck(app, f.projectId, { schemaVersion: 1 })).toEqual({ ok: true, schemaVersion: 1 });
    await app.query("ROLLBACK");
  });

  test("an unknown schema version refuses on the real session without sending a statement", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    const sent: string[] = [];
    const recording = { query: (sql: string, params?: unknown[]) => (sent.push(sql), app.query(sql, params)) } as unknown as Pick<Client, "query">;
    for (const schemaVersion of [0, 2, DATA_SCHEMA_VERSION + 1]) {
      expect(await runPostCheck(recording, f.projectId, { schemaVersion })).toEqual({ ok: false, code: "post_check_version_unsupported" });
    }
    expect(sent).toEqual([]);
    await app.query("ROLLBACK");
  });

  test("a session that is not the proved migration session gets no catalog query: an untrusted path and a missing lock", async () => {
    const f = await provisionedProject();
    const plain = await plainApp(f);
    await lockedTransaction(plain, f.projectId);
    expect(await runPostCheck(plain, f.projectId, { schemaVersion: 1 })).toEqual({ ok: false, code: "post_check_precondition_failed" });
    await plain.query("ROLLBACK");
    const app = await trustedApp(f);
    await app.query(BEGIN_RC);
    expect(await runPostCheck(app, f.projectId, { schemaVersion: 1 })).toEqual({ ok: false, code: "post_check_precondition_failed" });
    await app.query("ROLLBACK");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("D2: role changes leave a lock on the shared role catalogs that an ordinary migration does not", () => {
  /** The detector's own condition, read independently of the post-check: this backend's locks above AccessShareLock. */
  const heldRoleLocks = async (c: Client) =>
    (
      await c.query<{ rel: string; mode: string }>(
        `SELECT cl.relname::text AS rel, l.mode::text AS mode
           FROM pg_locks l JOIN pg_class cl ON cl.oid = l.relation
          WHERE l.locktype = 'relation' AND l.pid = pg_backend_pid() AND l.granted AND l.mode <> 'AccessShareLock'
            AND l.relation IN ('pg_catalog.pg_authid'::regclass, 'pg_catalog.pg_db_role_setting'::regclass, 'pg_catalog.pg_auth_members'::regclass)
          ORDER BY 1, 2`,
      )
    ).rows;

  test("a plain migration holds none of them, statement by statement: DDL, grants, comments, defaults, triggers, and the discipline and the post-check's own reads", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const { userRole: user, anonRole: anon, appRole: appRole } = f.names;
    const base = "create table public.t (id serial primary key, user_id text default auth.uid(), title text);";
    const statements = [
      "create type public.s as enum ('a', 'b')",
      "create domain public.d as text check (length(value) < 9)",
      base,
      `${base} create index t_i on public.t (user_id)`,
      `${base} alter table public.t enable row level security; alter table public.t force row level security`,
      `${base} create policy p on public.t to ${user} using (true) with check (true)`,
      `${base} create policy p on public.t to ${user}, ${anon} using (true); alter policy p on public.t to ${user}`,
      "create function public.fn() returns int language sql as 'select 1'",
      `create function public.fn() returns int language sql as 'select 1'; revoke execute on function public.fn() from public; grant execute on function public.fn() to ${user}`,
      `${base} grant select, insert, update, delete on public.t to ${user}, ${anon}; revoke insert on public.t from ${anon}`,
      `${base} grant select (title) on public.t to ${user}`,
      `${base} comment on table public.t is 'x'; comment on column public.t.title is 'y'`,
      `${base} create view public.v with (security_invoker = true) as select id from public.t; grant select on public.v to ${user}`,
      `create sequence public.sq; grant usage, select on sequence public.sq to ${user}`,
      `alter default privileges for role ${appRole} in schema public grant select on tables to ${user}`,
      `${base} create function public.tf() returns trigger language plpgsql as $f$ begin return new; end $f$; create trigger tr before update on public.t for each row execute function public.tf()`,
      `${base} alter table public.t add column z int; alter table public.t rename column z to y; alter table public.t drop column y`,
      `${base} alter table public.t rename to t2; drop table public.t2`,
      `${base} create table public.c (id int primary key, t int references public.t (id) on delete cascade)`,
      `${base} alter table public.t owner to ${appRole}`,
      `set local role ${user}; select 1`,
      "select pg_catalog.set_config('manyforge.uid', 'u1', true)",
    ];
    for (const sql of statements) {
      await lockedTransaction(app, f.projectId);
      await applySql(app, sql);
      expect({ sql, held: await heldRoleLocks(app) }).toEqual({ sql, held: [] });
      await app.query("ROLLBACK");
    }
    // The whole realistic migration, then the discipline and the post-check's own reads on top.
    await lockedTransaction(app, f.projectId);
    await applySql(app, `${base} alter table public.t enable row level security; alter table public.t force row level security; create policy p on public.t using (true);`);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect(await runPostCheck(app, f.projectId, { schemaVersion: 1 })).toEqual({ ok: true, schemaVersion: 1 });
    expect(await heldRoleLocks(app)).toEqual([]);
    await app.query("ROLLBACK");
  }, 120_000);

  const RLS_ON = "alter table public.t enable row level security; alter table public.t force row level security; create policy p on public.t using (true);";
  const setup = "create table public.t (id int);";

  const detected: Array<{ name: string; sql: (n: Fixture["names"]) => string; expected: (n: Fixture["names"]) => PostCheckViolation[]; locks: string[] }> = [
    { name: "self ALTER ROLE ... PASSWORD", sql: (n) => `alter role ${n.appRole} password 'changed'`, expected: () => [{ code: "role_change_detected", object: "pg_authid" }], locks: ["pg_authid"] },
    { name: "self ALTER ROLE ... PASSWORD NULL", sql: (n) => `alter role ${n.appRole} password null`, expected: () => [{ code: "role_change_detected", object: "pg_authid" }], locks: ["pg_authid"] },
    {
      name: "self ALTER ROLE ... IN DATABASE ... SET search_path = public (the value the project already has)",
      sql: (n) => `alter role ${n.appRole} in database ${n.database} set search_path = public`,
      expected: () => [{ code: "role_change_detected", object: "pg_db_role_setting" }],
      locks: ["pg_db_role_setting"],
    },
    {
      name: "self ALTER ROLE ... SET work_mem",
      sql: (n) => `alter role ${n.appRole} set work_mem = '2MB'`,
      expected: (n) => [
        { code: "role_change_detected", object: "pg_db_role_setting" },
        { code: "role_setting_forbidden", object: n.appRole },
      ],
      locks: ["pg_db_role_setting"],
    },
    {
      name: "self ALTER ROLE ... RESET ALL (the global row: nothing visible changes, the lock is the only trace)",
      sql: (n) => `alter role ${n.appRole} reset all`,
      expected: () => [{ code: "role_change_detected", object: "pg_db_role_setting" }],
      locks: ["pg_db_role_setting"],
    },
    {
      name: "self ALTER ROLE ... IN DATABASE ... RESET ALL",
      sql: (n) => `alter role ${n.appRole} in database ${n.database} reset all`,
      expected: (n) => [
        { code: "role_change_detected", object: "pg_db_role_setting" },
        { code: "role_setting_missing", object: n.appRole },
      ],
      locks: ["pg_db_role_setting"],
    },
    {
      name: "a password change inside a function's exception block (a subtransaction that commits)",
      sql: (n) => `create function public.fx() returns void language plpgsql as $f$ begin begin execute 'alter role ${n.appRole} password ''z'''; exception when others then null; end; end $f$; select public.fx();`,
      expected: () => [{ code: "role_change_detected", object: "pg_authid" }],
      locks: ["pg_authid"],
    },
  ];
  for (const t of detected) {
    test(`detected: ${t.name}`, async () => {
      const f = await provisionedProject();
      const app = await trustedApp(f);
      const result = await tenantThenCheck(f, app, `${setup} ${RLS_ON} ${t.sql(f.names)}`);
      const held = await heldRoleLocks(app);
      expect(held.map((row) => row.rel)).toEqual(t.locks);
      expect(held.every((row) => row.mode === "RowExclusiveLock")).toBe(true);
      expect(violationsOf(result)).toEqual(t.expected(f.names));
      await app.query("ROLLBACK");
      // Rolled back: the next session sees the old state (it logs in with the stored password).
      const again = await trustedApp(f);
      expect((await again.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    }, 60_000);
  }

  test("a change rolled back to a savepoint leaves no lock and no violation; one that is released is detected (a savepoint is against the caller's rules: this only shows the lock)", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    await app.query("SAVEPOINT s");
    await app.query(`ALTER ROLE ${f.names.appRole} PASSWORD 'changed'`);
    expect((await heldRoleLocks(app)).map((r) => r.rel)).toEqual(["pg_authid"]);
    await app.query("ROLLBACK TO s");
    expect(await heldRoleLocks(app)).toEqual([]);
    expect(await restoreSessionDiscipline(app, f.projectId)).toEqual({ ok: true });
    expect(await runPostCheck(app, f.projectId, { schemaVersion: 1 })).toEqual({ ok: true, schemaVersion: 1 });
    await app.query("SAVEPOINT s2");
    await app.query(`ALTER ROLE ${f.names.appRole} PASSWORD 'changed'`);
    await app.query("RELEASE s2");
    expect(violationsOf(await runPostCheck(app, f.projectId, { schemaVersion: 1 }))).toEqual([{ code: "role_change_detected", object: "pg_authid" }]);
    await app.query("ROLLBACK");
  });

  test("it is the trace of the act in this transaction: a role change that another session committed earlier is not detected here (the post-commit verifier covers it)", async () => {
    const f = await provisionedProject();
    const su = await superuser(f);
    await su.query(`ALTER ROLE ${f.names.anonRole} NOLOGIN`);
    const app = await trustedApp(f);
    expect(await tenantThenCheck(f, app, "")).toEqual({ ok: true, schemaVersion: 1 });
    await app.query("ROLLBACK");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("catalog post-check v1: state an administrator seeded before the migration", () => {
  /** Seeds with the superuser, then runs the post-check on the migration login with no tenant SQL. */
  async function seeded(seed: (su: Client, n: Fixture["names"]) => Promise<void>): Promise<{ f: Fixture; result: PostCheckResult; app: Client }> {
    const f = await provisionedProject();
    const su = await superuser(f);
    await seed(su, f.names);
    const app = await trustedApp(f); // after the seed, so role settings apply to this login
    const result = await tenantThenCheck(f, app, "");
    return { f, result, app };
  }

  test("an extra schema", async () => {
    const { result, app } = await seeded((su, n) => su.query(`CREATE SCHEMA evil AUTHORIZATION ${n.ownerRole}`).then(() => undefined));
    expect(violationsOf(result)).toEqual([{ code: "schema_forbidden", object: "evil" }]);
    await app.query("ROLLBACK");
  });

  test("an object in `public` owned by someone other than `_app`: a table and a function", async () => {
    const { result, app } = await seeded(async (su, n) => {
      await su.query(`CREATE TABLE public.t (id int); ALTER TABLE public.t ENABLE ROW LEVEL SECURITY; ALTER TABLE public.t FORCE ROW LEVEL SECURITY; ALTER TABLE public.t OWNER TO ${n.userRole}`);
      await su.query(`CREATE FUNCTION public.g() RETURNS int LANGUAGE sql AS 'select 1'; ALTER FUNCTION public.g() OWNER TO ${n.anonRole}`);
    });
    expect(violationsOf(result)).toEqual([
      { code: "owner_forbidden", object: "public.g()" },
      { code: "owner_forbidden", object: "public.t" },
    ]);
    await app.query("ROLLBACK");
  });

  test("an extension other than plpgsql", async () => {
    const { result, app } = await seeded((su) => su.query("CREATE EXTENSION pgcrypto SCHEMA public").then(() => undefined));
    expect(violationsOf(result)).toContainEqual({ code: "extension_forbidden", object: "pgcrypto" });
    await app.query("ROLLBACK");
  });

  test("a foreign table", async () => {
    const { result, app } = await seeded((su) =>
      su.query("CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE public.ft (id int) SERVER s").then(() => undefined),
    );
    expect(violationsOf(result)).toContainEqual({ code: "relation_kind_forbidden", object: "public.ft" });
    await app.query("ROLLBACK");
  });

  test("a large object", async () => {
    const { result, app } = await seeded((su) => su.query("SELECT lo_create(0)").then(() => undefined));
    expect(violationsOf(result)).toEqual([{ code: "large_object_present" }]);
    await app.query("ROLLBACK");
  });

  test("a setting on a managed role: an extra one on `_app`, one on a request role; the expected search_path alone is fine; database-wide settings are not judged", async () => {
    const extra = await seeded((su, n) => su.query(`ALTER ROLE ${n.appRole} IN DATABASE ${n.database} SET work_mem = '1MB'`).then(() => undefined));
    expect(violationsOf(extra.result)).toEqual([{ code: "role_setting_forbidden", object: extra.f.names.appRole }]);
    await extra.app.query("ROLLBACK");
    await endAll();

    const request = await seeded((su, n) => su.query(`ALTER ROLE ${n.anonRole} SET statement_timeout = '5s'`).then(() => undefined));
    expect(violationsOf(request.result)).toEqual([{ code: "role_setting_forbidden", object: request.f.names.anonRole }]);
    await request.app.query("ROLLBACK");
    await endAll();

    const own = await seeded((su, n) => su.query(`ALTER ROLE ${n.ownerRole} IN DATABASE ${n.database} SET search_path = public`).then(() => undefined));
    expect(violationsOf(own.result)).toEqual([{ code: "role_setting_forbidden", object: own.f.names.ownerRole }]);
    await own.app.query("ROLLBACK");
    await endAll();

    const database = await seeded((su, n) => su.query(`ALTER DATABASE ${n.database} SET work_mem = '2MB'`).then(() => undefined));
    expect(database.result).toEqual({ ok: true, schemaVersion: 1 }); // documented: not ManyForge's setting
    await database.app.query("ROLLBACK");
  }, 120_000);

  test("the expected search_path=public entries are required for `_app` and `_rt`: a missing one is role_setting_missing", async () => {
    const app1 = await seeded((su, n) => su.query(`ALTER ROLE ${n.appRole} IN DATABASE ${n.database} RESET search_path`).then(() => undefined));
    expect(violationsOf(app1.result)).toEqual([{ code: "role_setting_missing", object: app1.f.names.appRole }]);
    await app1.app.query("ROLLBACK");
    await endAll();
    const rt = await seeded((su, n) => su.query(`ALTER ROLE ${n.runtimeRole} IN DATABASE ${n.database} RESET ALL`).then(() => undefined));
    expect(violationsOf(rt.result)).toEqual([{ code: "role_setting_missing", object: rt.f.names.runtimeRole }]);
    await rt.app.query("ROLLBACK");
  }, 60_000);

  test("L1: many drifted platform objects, each reported on two lines (expected and actual), are listed once each and none is lost to the cut", async () => {
    const { result, app } = await seeded(async (su, n) => {
      await su.query(`ALTER TABLE manyforge.migrations OWNER TO ${n.appRole}`); // the table, its index, its sequence, two types
      await su.query("GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC; GRANT EXECUTE ON FUNCTION auth.role() TO PUBLIC; GRANT EXECUTE ON FUNCTION manyforge.apply(text) TO PUBLIC");
      await su.query(`GRANT USAGE ON SCHEMA auth TO PUBLIC; GRANT USAGE ON SCHEMA manyforge TO PUBLIC; GRANT CREATE ON SCHEMA public TO ${n.anonRole}`);
      await su.query("ALTER POLICY migrations_app_select ON manyforge.migrations USING (false); ALTER POLICY migrations_app_insert ON manyforge.migrations WITH CHECK (false)");
    });
    expect(violationsOf(result).map((v) => `${v.code}: ${v.object ?? ""}`)).toEqual(
      [
        "function auth.role()",
        "function auth.uid()",
        "function manyforge.apply(sql text)",
        "policy manyforge.migrations migrations_app_insert",
        "policy manyforge.migrations migrations_app_select",
        "relation manyforge.migrations",
        "relation manyforge.migrations_pkey",
        "relation manyforge.migrations_seq_seq",
        "schema auth",
        "schema manyforge",
        "schema public",
        "type manyforge._migrations",
        "type manyforge.migrations",
      ].map((object) => `platform_layout_drift: ${object}`),
    );
    expect(result).toMatchObject({ truncated: false });
    await app.query("ROLLBACK");
  });

  test("L1: 22 identical rows from one check (a setting on `_app` in 22 databases) do not crowd out a different violation, and the answer lists each label once", async () => {
    const f = await provisionedProject();
    const su = await superuser(f);
    const cluster = new Client({ connectionString: SUPERUSER_URL as string });
    cluster.on("error", () => {});
    await cluster.connect();
    clients.push(cluster);
    const others = Array.from({ length: 22 }, (_, i) => `mfd_gate_dup_${f.names.hex.slice(0, 12)}_${String(i)}`);
    try {
      for (const name of others) {
        await cluster.query(`CREATE DATABASE ${name} TEMPLATE template0`);
        await cluster.query(`ALTER ROLE ${f.names.appRole} IN DATABASE ${name} SET work_mem = '1MB'`);
      }
      await su.query(`ALTER ROLE ${f.names.anonRole} SET statement_timeout = '5s'`); // the one that must not be lost
      const app = await trustedApp(f);
      const result = await tenantThenCheck(f, app, "");
      expect(violationsOf(result)).toEqual([
        { code: "role_setting_forbidden", object: f.names.anonRole },
        { code: "role_setting_forbidden", object: f.names.appRole },
      ]);
      expect(result).toMatchObject({ truncated: false });
      await app.query("ROLLBACK");
    } finally {
      for (const name of others) await cluster.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    }
  }, 120_000);

  test("default privileges of `_own` or `_app` that name PUBLIC", async () => {
    const { result, app, f } = await seeded((su, n) => su.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${n.ownerRole} IN SCHEMA auth GRANT SELECT ON TABLES TO PUBLIC`).then(() => undefined));
    expect(violationsOf(result)).toEqual([{ code: "default_acl_forbidden", object: `${f.names.ownerRole} in auth` }]);
    await app.query("ROLLBACK");
  });

  const tamper: Array<{ name: string; sql: (n: Fixture["names"]) => string; expected: PostCheckViolation[]; extra?: PostCheckViolation[] }> = [
    {
      name: "FORCE ROW LEVEL SECURITY removed from the ledger",
      sql: () => "ALTER TABLE manyforge.migrations NO FORCE ROW LEVEL SECURITY",
      expected: [
        { code: "platform_layout_drift", object: "relation manyforge.migrations" },
        { code: "rls_not_forced", object: "manyforge.migrations" },
      ],
    },
    { name: "a ledger policy dropped", sql: () => "DROP POLICY migrations_app_insert ON manyforge.migrations", expected: [{ code: "platform_layout_drift", object: "policy manyforge.migrations migrations_app_insert" }] },
    {
      name: "a ledger policy narrowed",
      sql: () => "ALTER POLICY migrations_app_select ON manyforge.migrations USING (id <> 'x')",
      expected: [{ code: "platform_layout_drift", object: "policy manyforge.migrations migrations_app_select" }],
    },
    {
      name: "a ledger policy added",
      sql: (n) => `CREATE POLICY extra ON manyforge.migrations FOR UPDATE TO ${n.appRole} USING (true)`,
      expected: [{ code: "platform_layout_drift", object: "policy manyforge.migrations extra" }],
    },
    {
      name: "UPDATE granted on the ledger (inside the generic table allowance, so only the layout catches it)",
      sql: (n) => `GRANT UPDATE ON manyforge.migrations TO ${n.appRole}`,
      expected: [{ code: "platform_layout_drift", object: "relation manyforge.migrations" }],
    },
    {
      name: "the ledger's owner changed",
      // ALTER TABLE ... OWNER cascades to the table's indexes, its identity sequence and its row and array types.
      sql: (n) => `ALTER TABLE manyforge.migrations OWNER TO ${n.appRole}`,
      expected: [
        { code: "platform_layout_drift", object: "relation manyforge.migrations" },
        { code: "platform_layout_drift", object: "relation manyforge.migrations_pkey" },
        { code: "platform_layout_drift", object: "relation manyforge.migrations_seq_seq" },
        { code: "platform_layout_drift", object: "type manyforge._migrations" },
        { code: "platform_layout_drift", object: "type manyforge.migrations" },
      ],
    },
    {
      name: "a grant option on `manyforge` USAGE for `_app` (the description marks the grant option)",
      sql: (n) => `GRANT USAGE ON SCHEMA manyforge TO ${n.appRole} WITH GRANT OPTION`,
      expected: [{ code: "platform_layout_drift", object: "schema manyforge" }],
    },
    {
      name: "a grant option on the ledger's SELECT and INSERT for `_app`",
      sql: (n) => `GRANT SELECT, INSERT ON manyforge.migrations TO ${n.appRole} WITH GRANT OPTION`,
      expected: [
        { code: "acl_forbidden", object: "manyforge.migrations" },
        { code: "platform_layout_drift", object: "relation manyforge.migrations" },
      ],
    },
    { name: "a column added to the ledger", sql: () => "ALTER TABLE manyforge.migrations ADD COLUMN extra int", expected: [{ code: "platform_layout_drift", object: "columns manyforge.migrations" }] },
    {
      name: "manyforge.apply made SECURITY DEFINER",
      sql: () => "ALTER FUNCTION manyforge.apply(text) SECURITY DEFINER",
      expected: [{ code: "platform_layout_drift", object: "function manyforge.apply(sql text)" }],
    },
    {
      name: "EXECUTE on manyforge.apply granted to PUBLIC (inside the generic function allowance, so only the layout catches it)",
      sql: () => "GRANT EXECUTE ON FUNCTION manyforge.apply(text) TO PUBLIC",
      expected: [{ code: "platform_layout_drift", object: "function manyforge.apply(sql text)" }],
    },
    {
      name: "auth.role() dropped",
      sql: () => "DROP FUNCTION auth.role()",
      expected: [{ code: "platform_layout_drift", object: "function auth.role()" }],
    },
    {
      name: "an extra function in auth",
      sql: (n) => `CREATE FUNCTION auth.extra() RETURNS int LANGUAGE sql AS 'select 1'; ALTER FUNCTION auth.extra() OWNER TO ${n.ownerRole}`,
      expected: [{ code: "platform_layout_drift", object: "function auth.extra()" }],
    },
    {
      name: "an extra table in auth",
      sql: (n) => `CREATE TABLE auth.users2 (id int); ALTER TABLE auth.users2 OWNER TO ${n.ownerRole}`,
      expected: [
        { code: "platform_layout_drift", object: "columns auth.users2" },
        { code: "platform_layout_drift", object: "constraints auth.users2" },
        { code: "platform_layout_drift", object: "relation auth.users2" },
        { code: "platform_layout_drift", object: "triggers auth.users2" },
        { code: "platform_layout_drift", object: "type auth._users2" },
        { code: "platform_layout_drift", object: "type auth.users2" },
        { code: "rls_not_enabled", object: "auth.users2" },
      ],
    },
    {
      name: "a trigger on the ledger",
      sql: (n) => `CREATE FUNCTION manyforge.trg() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end'; ALTER FUNCTION manyforge.trg() OWNER TO ${n.ownerRole};
                   CREATE TRIGGER t BEFORE INSERT ON manyforge.migrations FOR EACH ROW EXECUTE FUNCTION manyforge.trg()`,
      expected: [
        { code: "platform_layout_drift", object: "function manyforge.trg()" },
        { code: "platform_layout_drift", object: "triggers manyforge.migrations" },
      ],
    },
    { name: "the schema `manyforge` given to `_app`", sql: (n) => `ALTER SCHEMA manyforge OWNER TO ${n.appRole}`, expected: [{ code: "platform_layout_drift", object: "schema manyforge" }] },
    { name: "CREATE on `public` granted to a request role", sql: (n) => `GRANT CREATE ON SCHEMA public TO ${n.anonRole}`, expected: [{ code: "platform_layout_drift", object: "schema public" }] },
    { name: "USAGE on `auth` granted to PUBLIC", sql: () => "GRANT USAGE ON SCHEMA auth TO PUBLIC", expected: [{ code: "platform_layout_drift", object: "schema auth" }] },
  ];

  for (const t of tamper) {
    test(`platform layout: ${t.name}`, async () => {
      const { result, app } = await seeded((su, n) => su.query(t.sql(n)).then(() => undefined));
      expect(violationsOf(result)).toEqual(t.expected);
      await app.query("ROLLBACK");
    }, 60_000);
  }

  test("the layout is exact on a clean project: nothing missing and nothing extra, on this PostgreSQL major", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const result = await tenantThenCheck(f, app, "");
    expect(result).toEqual({ ok: true, schemaVersion: 1 });
    await app.query("ROLLBACK");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("the ledger delta", () => {
  test("a clean migration end to end: the gate passes, the transaction commits, and the table and the ledger row exist", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const sql = `create table public.todos (id serial primary key, title text); ${"alter table public.todos enable row level security; alter table public.todos force row level security;"}`;
    expect(await runGate(f, app, { index: 1, sql })).toEqual({ stage: "committed", ledgerSize: 1 });
    expect(await exists(f, "public.todos")).toBe(true);
    expect(await ledgerIds(f)).toEqual([idOf(1)]);
    // A second migration on top of a ledger that already holds a row.
    const sql2 = "create index todos_title_idx on public.todos (title);";
    expect(await runGate(f, app, { index: 2, sql: sql2 })).toEqual({ stage: "committed", ledgerSize: 2 });
    expect(await ledgerIds(f)).toEqual([idOf(1), idOf(2)]);
  }, 60_000);

  test("a post-check violation stops the gate before the ledger insert, and the caller's rollback leaves nothing committed and no lock held", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const outcome = await runGate(f, app, { index: 1, sql: "create table public.todos (id int)" });
    expect(outcome).toMatchObject({ stage: "post_check", result: { ok: false, code: "post_check_violations", violations: [{ code: "rls_not_enabled", object: "public.todos" }] } });
    expect(await exists(f, "public.todos")).toBe(false);
    expect(await ledgerIds(f)).toEqual([]);
    // The transaction ended, so the project lock is free for the next holder.
    const other = await trustedApp(f);
    await other.query(BEGIN_RC);
    expect(await acquireProjectTransactionLock(other, f.projectId, { waitMs: 0 })).toEqual({ ok: true });
    await other.query("ROLLBACK");
  });

  test("a session-discipline failure and a deferred constraint also roll everything back", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const outcome = await runGate(f, app, {
      index: 1,
      sql: "create table public.p (id int primary key); create table public.c (p int references public.p (id) deferrable initially deferred); insert into public.c values (1);",
    });
    expect(outcome).toMatchObject({ stage: "discipline", result: { ok: false, code: "deferred_constraint_violation", errorCode: "23503" } });
    expect(await exists(f, "public.p")).toBe(false);
    expect(await ledgerIds(f)).toEqual([]);

    const readOnly = await runGate(f, app, { index: 2, sql: "create table public.q (id int)", tweak: (c) => c.query("SET TRANSACTION READ ONLY").then(() => undefined) });
    expect(readOnly).toMatchObject({ stage: "discipline", result: { ok: false, code: "session_transaction_unsafe" } });
    expect(await exists(f, "public.q")).toBe(false);
  });

  const rlsOn = (t: string) => `alter table public.${t} enable row level security; alter table public.${t} force row level security;`;
  const ok1 = `create table public.t1 (id int); ${rlsOn("t1")}`;

  test("the migration's own SQL writes a second ledger row: refused as a changed baseline", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const forged = `insert into manyforge.migrations (id, checksum) values ('${idOf(0, "forged")}', decode('${"ab".repeat(32)}', 'hex'));`;
    const outcome = await runGate(f, app, { index: 1, sql: `${ok1} ${forged}` });
    expect(outcome).toEqual({ stage: "delta", result: { ok: false, code: "ledger_delta_baseline_changed" } });
    expect(await ledgerIds(f)).toEqual([]);
    expect(await exists(f, "public.t1")).toBe(false);
  });

  test("the migration's own SQL writes a row with the candidate's id first: the platform's plain INSERT fails with a unique violation, so a row that survives is the platform's", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    // Whatever checksum the tenant SQL writes, the id is the primary key.
    const forged = `insert into manyforge.migrations (id, checksum) values ('${idOf(1)}', decode('${"00".repeat(32)}', 'hex'));`;
    const outcome = await runGate(f, app, { index: 1, sql: `${ok1} ${forged}` });
    expect(outcome).toEqual({ stage: "insert", result: "23505" });
    expect(await ledgerIds(f)).toEqual([]);
    expect(await exists(f, "public.t1")).toBe(false);
  });

  test("the platform's insert records the wrong checksum, none, or two rows", async () => {
    for (const [label, insert, code] of [
      ["wrong checksum", (c: Client, id: string) => insertRow(c, id, Buffer.alloc(32, 7)).then(() => undefined), "ledger_delta_candidate_mismatch"],
      ["no row", () => Promise.resolve(), "ledger_delta_candidate_missing"],
      [
        "two rows",
        async (c: Client, id: string, checksum: Buffer) => {
          await insertRow(c, id, checksum);
          await insertRow(c, `${id}_x`, checksum);
        },
        "ledger_delta_baseline_changed",
      ],
    ] as const) {
      const f = await provisionedProject();
      const app = await trustedApp(f);
      const outcome = await runGate(f, app, { index: 1, sql: ok1, insert });
      expect({ label, outcome }).toEqual({ label, outcome: { stage: "delta", result: { ok: false, code } } });
      expect(await ledgerIds(f)).toEqual([]);
      await endAll();
    }
  }, 120_000);

  test("another session changes the ledger while the migration runs (it ignored the lock): an added, a removed and an altered baseline row are all refused", async () => {
    for (const [label, change] of [
      ["row added", (su: Client) => su.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1::text, $2::bytea)", [idOf(0, "late"), Buffer.alloc(32, 1)])],
      ["row removed", (su: Client) => su.query("DELETE FROM manyforge.migrations WHERE id = $1::text", [idOf(-5)])],
      ["row altered", (su: Client) => su.query("UPDATE manyforge.migrations SET checksum = $2::bytea WHERE id = $1::text", [idOf(-5), Buffer.alloc(32, 9)])],
    ] as const) {
      const f = await provisionedProject();
      const app = await trustedApp(f);
      const su = await superuser(f);
      await insertRow(app, idOf(-5), checksumOf(-5));
      const outcome = await runGate(f, app, { index: 1, sql: ok1, tweak: async () => void (await change(su)) });
      expect({ label, outcome }).toEqual({ label, outcome: { stage: "delta", result: { ok: false, code: "ledger_delta_baseline_changed" } } });
      await endAll();
    }
  }, 120_000);

  test("a baseline row whose seq is above the next identity value makes the new row's seq not follow it: refused, so the history stays valid for the next decision", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const su = await superuser(f);
    await su.query(OVERRIDE, [idOf(-1), checksumOf(-1), "1000000000"]); // an older id with an enormous seq
    const outcome = await runGate(f, app, { index: 1, sql: ok1 });
    expect(outcome).toEqual({ stage: "delta", result: { ok: false, code: "ledger_delta_seq_not_after_baseline" } });
    expect(await ledgerIds(f)).toEqual([idOf(-1)]);
  });

  test("the baseline digest is the definition the unit tests pin: PostgreSQL and a JS recomputation agree, for large and unusual rows too", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const su = await superuser(f);
    const rows = [
      { id: idOf(1), checksum: checksumOf(1), seq: "3" },
      { id: idOf(2, "mid"), checksum: Buffer.alloc(32, 0), seq: "9223372036854775807" },
      { id: idOf(3, "zz"), checksum: Buffer.alloc(32, 255), seq: "4" },
    ];
    for (const row of rows) await su.query(OVERRIDE, [row.id, row.checksum, row.seq]);
    await lockedTransaction(app, f.projectId);
    const result = await captureLedgerBaseline(app, f.projectId);
    await app.query("ROLLBACK");
    const hashes = rows
      .map((row) => ({ seq: BigInt(row.seq), h: createHash("sha256").update(Buffer.concat([Buffer.from(row.id), Buffer.from([0]), row.checksum, Buffer.from([0]), Buffer.from(row.seq)])).digest("hex") }))
      .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : a.h < b.h ? -1 : 1));
    expect(result).toEqual({ ok: true, baseline: { count: 3, maxSeq: "9223372036854775807", digest: createHash("sha256").update(hashes.map((x) => x.h).join("")).digest("hex") } });
  });

  test("the baseline refuses a ledger with an oversized id or with more than the maximum number of rows", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    const su = await superuser(f);
    await su.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ($1::text, $2::bytea)", [`20260101000000_${"x".repeat(200)}`, Buffer.alloc(32)]);
    await lockedTransaction(app, f.projectId);
    expect(await captureLedgerBaseline(app, f.projectId)).toEqual({ ok: false, code: "ledger_delta_invalid" });
    await app.query("ROLLBACK");

    await su.query("DELETE FROM manyforge.migrations");
    await su.query(
      `INSERT INTO manyforge.migrations (id, checksum)
       SELECT to_char(timestamp '2000-01-01' + (g || ' seconds')::interval, 'YYYYMMDDHH24MISS') || '_m', decode(repeat('ab', 32), 'hex')
         FROM generate_series(1, $1::int) g`,
      [MAX_LEDGER_HISTORY + 1],
    );
    await lockedTransaction(app, f.projectId);
    expect(await captureLedgerBaseline(app, f.projectId)).toEqual({ ok: false, code: "ledger_delta_too_large" });
    await app.query("ROLLBACK");
  }, 60_000);

  test("capture is read-only, and both reads refuse a session that is not the proved migration session", async () => {
    const f = await provisionedProject();
    const app = await trustedApp(f);
    await lockedTransaction(app, f.projectId);
    expect(await captureLedgerBaseline(app, f.projectId)).toMatchObject({ ok: true, baseline: { count: 0, maxSeq: null } });
    expect((await app.query("SELECT pg_catalog.pg_current_xact_id_if_assigned()::text AS xid")).rows[0]).toEqual({ xid: null });
    await app.query("ROLLBACK");

    await app.query(BEGIN_RC); // no lock
    expect(await captureLedgerBaseline(app, f.projectId)).toEqual({ ok: false, code: "ledger_delta_precondition_failed" });
    expect(await verifyLedgerDelta(app, f.projectId, { count: 0, maxSeq: null, digest: createHash("sha256").update("").digest("hex") }, { id: idOf(1), checksum: checksumOf(1) })).toEqual({
      ok: false,
      code: "ledger_delta_precondition_failed",
    });
    await app.query("ROLLBACK");
  });
});
