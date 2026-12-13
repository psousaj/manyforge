import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  MAX_LEDGER_HISTORY,
  canonicalMigrationId,
  decideMigrationAgainstHistory,
  decideMigrationFromLedger,
  isCanonicalLedgerSeq,
  isCanonicalMigrationId,
  migrationChecksum,
  type LedgerEntry,
  type MigrationCandidate,
} from "./migration-ledger";
import { deriveDataNames } from "./names";
import { projectLockKey, type LockClient } from "./project-lock";

const project = (n: number): string => `prj_${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const sum = (text: string) => createHash("sha256").update(text).digest();
const ID_A = "20260101000000_create_todos";
const ID_B = "20260102000000_add_index";
const ID_C = "20260103000000_add_column";
/** The i-th of a run of canonical ids, one second apart from 2020-01-01T00:00:00Z. */
const nthId = (i: number) => canonicalMigrationId({ plannedAt: new Date(Date.UTC(2020, 0, 1) + i * 1000), name: "m" });
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}
const entry = (id: string, text: string, seq: number): LedgerEntry => ({ id, checksum: sum(text), seq: String(seq) });
const candidate = (id: string, text: string): MigrationCandidate => ({ id, checksum: sum(text) });

describe("canonicalMigrationId", () => {
  test("is deterministic: 14-digit UTC timestamp, underscore, name; sub-second time is dropped", () => {
    const plan = { plannedAt: new Date("2026-03-04T05:06:07.999Z"), name: "create_todos" };
    expect(canonicalMigrationId(plan)).toBe("20260304050607_create_todos");
    expect(canonicalMigrationId({ plannedAt: new Date("2026-03-04T05:06:07.000Z"), name: "create_todos" })).toBe("20260304050607_create_todos");
    expect(canonicalMigrationId({ plannedAt: new Date("2026-12-31T23:59:59Z"), name: "a" })).toBe("20261231235959_a");
    expect(canonicalMigrationId({ plannedAt: new Date("1000-01-01T00:00:00Z"), name: "a" })).toBe("10000101000000_a");
  });

  test("uses UTC, never the local zone", () => {
    expect(canonicalMigrationId({ plannedAt: new Date("2026-01-01T00:30:00+05:00"), name: "x" })).toBe("20251231193000_x");
  });

  test("refuses a name that is not already a 1 to 64 character slug (nothing is repaired)", () => {
    const at = new Date("2026-01-01T00:00:00Z");
    for (const name of ["", "A", "a-b", "a b", "a.b", "é", "a\n", "x".repeat(65), "a/b", "a\u0000"]) {
      expect(() => canonicalMigrationId({ plannedAt: at, name })).toThrow(RangeError);
    }
    expect(canonicalMigrationId({ plannedAt: at, name: "x".repeat(64) })).toBe(`20260101000000_${"x".repeat(64)}`);
    expect(canonicalMigrationId({ plannedAt: at, name: "_" })).toBe("20260101000000__");
  });

  test("a plannedAt that is not a Date, or a plan that is not an object, is the documented RangeError (never a TypeError)", () => {
    for (const plannedAt of ["2026-01-01T00:00:00Z", 1_767_225_600_000, undefined, null, {}, { getTime: () => 0 }, [], Symbol("x")]) {
      expect(() => canonicalMigrationId({ plannedAt, name: "a" } as never)).toThrow(RangeError);
    }
    for (const plan of [null, undefined, "x", 5]) expect(() => canonicalMigrationId(plan as never)).toThrow(RangeError);
    expect(() => canonicalMigrationId({ plannedAt: new Date("2026-01-01T00:00:00Z"), name: 7 } as never)).toThrow(RangeError);
  });

  test("each plan field is read once", () => {
    let reads = 0;
    const plan = {
      get plannedAt() {
        reads++;
        return new Date("2026-01-01T00:00:00Z");
      },
      get name() {
        reads++;
        return "ok";
      },
    };
    expect(canonicalMigrationId(plan)).toBe("20260101000000_ok");
    expect(reads).toBe(2);
  });

  test("refuses an invalid date and years that do not have four digits", () => {
    expect(() => canonicalMigrationId({ plannedAt: new Date(Number.NaN), name: "a" })).toThrow(RangeError);
    expect(() => canonicalMigrationId({ plannedAt: new Date("0999-12-31T00:00:00Z"), name: "a" })).toThrow(RangeError);
    expect(() => canonicalMigrationId({ plannedAt: new Date("+010000-01-01T00:00:00Z"), name: "a" })).toThrow(RangeError);
  });

  test("everything it produces is canonical, and the check is strict", () => {
    expect(isCanonicalMigrationId(canonicalMigrationId({ plannedAt: new Date("2026-02-28T10:00:00Z"), name: "ok" }))).toBe(true);
    for (const bad of [
      "",
      "20260101000000",
      "20260101000000_",
      "2026010100000_x",
      "202601010000000_x",
      "20260101000000-x",
      "20260101000000_X",
      "20260101000000_a-b",
      "20260101000000_a\n",
      " 20260101000000_a",
      `20260101000000_${"x".repeat(65)}`,
      "20261301000000_x", // month 13
      "20260230000000_x", // 30 February
      "20260101250000_x", // hour 25
      "20260101006000_x", // minute 60
      "00000101000000_x",
      "09990101000000_x",
      "２０２６０１０１００００００_x", // full-width digits
    ]) {
      expect(isCanonicalMigrationId(bad)).toBe(false);
    }
    expect(isCanonicalMigrationId(undefined)).toBe(false);
    expect(isCanonicalMigrationId(20260101000000)).toBe(false);
    expect(isCanonicalMigrationId("20240229000000_leap")).toBe(true);
    expect(isCanonicalMigrationId("20230229000000_notleap")).toBe(false);
  });
});

describe("migrationChecksum", () => {
  test("is the sha256 of the exact UTF-8 bytes", () => {
    expect(migrationChecksum("abc").toString("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(migrationChecksum("").toString("hex")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(migrationChecksum("select 'é€😀';")).toEqual(createHash("sha256").update(Buffer.from([0x73, 0x65, 0x6c, 0x65, 0x63, 0x74, 0x20, 0x27, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0x27, 0x3b])).digest());
    expect(migrationChecksum("abc")).toHaveLength(32);
  });

  test("normalises nothing: line endings, BOM, trailing whitespace and Unicode forms all matter", () => {
    const base = migrationChecksum("a\nb");
    expect(migrationChecksum("a\r\nb").equals(base)).toBe(false);
    expect(migrationChecksum("a\nb\n").equals(base)).toBe(false);
    expect(migrationChecksum("a\nb ").equals(base)).toBe(false);
    expect(migrationChecksum("﻿a\nb").equals(base)).toBe(false);
    expect(migrationChecksum("é").equals(migrationChecksum("é"))).toBe(false);
    expect(migrationChecksum("﻿a").toString("hex")).toBe(createHash("sha256").update(Buffer.from([0xef, 0xbb, 0xbf, 0x61])).digest("hex"));
  });

  test("refuses text that has no exact UTF-8 form or that PostgreSQL could never run", () => {
    expect(() => migrationChecksum("a\ud800b")).toThrow(RangeError);
    expect(() => migrationChecksum("\udc00")).toThrow(RangeError);
    expect(() => migrationChecksum("a\u0000b")).toThrow(RangeError);
    expect(() => migrationChecksum(42 as unknown as string)).toThrow(TypeError);
    expect(migrationChecksum("😀").equals(migrationChecksum("😀"))).toBe(true);
  });
});

describe("isCanonicalLedgerSeq", () => {
  test("accepts canonical positive int8 values only", () => {
    for (const ok of ["1", "2", "10", "4000000000000", "9223372036854775807"]) expect(isCanonicalLedgerSeq(ok)).toBe(true);
    for (const bad of ["", "0", "00", "01", "-1", "+1", "1.0", "1e3", " 1", "1 ", "1\n", "9223372036854775808", "99999999999999999999", "0x10", "１", 1, 1n, null, undefined, {}]) {
      expect(isCanonicalLedgerSeq(bad)).toBe(false);
    }
  });
});

describe("decideMigrationAgainstHistory", () => {
  test("an empty ledger applies", () => {
    expect(decideMigrationAgainstHistory([], candidate(ID_A, "one"))).toEqual({ ok: true, decision: "apply", ledgerSize: 0 });
  });

  test("a newer id applies; the ledger size is reported", () => {
    expect(decideMigrationAgainstHistory([entry(ID_A, "one", 1)], candidate(ID_B, "two"))).toEqual({ ok: true, decision: "apply", ledgerSize: 1 });
  });

  test("the same id and checksum is already applied, even when it is not the newest", () => {
    const history = [entry(ID_A, "one", 1), entry(ID_B, "two", 2), entry(ID_C, "three", 3)];
    expect(decideMigrationAgainstHistory(history, candidate(ID_A, "one"))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 3 });
    expect(decideMigrationAgainstHistory(history, candidate(ID_C, "three"))).toMatchObject({ decision: "already_applied" });
  });

  test("the same id with a different checksum conflicts (one byte is enough)", () => {
    const history = [entry(ID_A, "one", 1), entry(ID_B, "two", 2)];
    expect(decideMigrationAgainstHistory(history, candidate(ID_A, "one "))).toEqual({ ok: false, code: "migration_conflict" });
    expect(decideMigrationAgainstHistory(history, candidate(ID_B, "TWO"))).toEqual({ ok: false, code: "migration_conflict" });
  });

  test("an unknown id older than the newest applied one is out of order", () => {
    const history = [entry(ID_A, "one", 1), entry(ID_C, "three", 2)];
    expect(decideMigrationAgainstHistory(history, candidate(ID_B, "two"))).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(decideMigrationAgainstHistory(history, candidate("20250101000000_older", "x"))).toEqual({ ok: false, code: "migration_out_of_order" });
  });

  test("order is the full id in code-unit order: same timestamp is ordered by name, and `_` sorts before letters", () => {
    const stamp = "20260101000000";
    expect(decideMigrationAgainstHistory([entry(`${stamp}_b`, "b", 1)], candidate(`${stamp}_a`, "a"))).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(decideMigrationAgainstHistory([entry(`${stamp}_a`, "a", 1)], candidate(`${stamp}_b`, "b"))).toMatchObject({ decision: "apply" });
    // PostgreSQL's locale collation could rank these the other way round; this order does not depend on it.
    expect(decideMigrationAgainstHistory([entry(`${stamp}_ab`, "x", 1)], candidate(`${stamp}_a_b`, "y"))).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(decideMigrationAgainstHistory([entry(`${stamp}_a_b`, "x", 1)], candidate(`${stamp}_ab`, "y"))).toMatchObject({ decision: "apply" });
    expect(decideMigrationAgainstHistory([entry(`${stamp}_a_`, "x", 1)], candidate(`${stamp}_a0`, "y"))).toEqual({ ok: false, code: "migration_out_of_order" });
  });

  test("already-applied is decided before order and conflict before order", () => {
    const history = [entry(ID_A, "one", 1), entry(ID_C, "three", 2)];
    expect(decideMigrationAgainstHistory(history, candidate(ID_A, "one"))).toMatchObject({ decision: "already_applied" });
    expect(decideMigrationAgainstHistory(history, candidate(ID_A, "changed"))).toMatchObject({ code: "migration_conflict" });
  });

  test("seq gaps are tolerated and nothing is inferred from them; rows may arrive in any order", () => {
    const history = [entry(ID_C, "three", 4_000_000_000_000), entry(ID_A, "one", 7), entry(ID_B, "two", 8_000)];
    expect(decideMigrationAgainstHistory(history, candidate("20260104000000_next", "n"))).toEqual({ ok: true, decision: "apply", ledgerSize: 3 });
    // sorted by seq numerically, not as text ("9" < "10" by value, not by characters)
    const nine = [entry(ID_A, "a", 9), entry(ID_B, "b", 10)];
    expect(decideMigrationAgainstHistory(nine, candidate("20260105000000_x", "x"))).toMatchObject({ decision: "apply" });
  });

  test("a history whose ids do not increase along seq is invalid and refuses even an already-applied id, in every input order", () => {
    const rows = [entry(ID_C, "three", 1), entry(ID_B, "two", 2), entry(ID_A, "one", 3)];
    for (const history of permutations(rows)) {
      for (const c of [candidate(ID_A, "one"), candidate(ID_B, "x"), candidate("20260109000000_new", "n")]) {
        expect(decideMigrationAgainstHistory(history, c)).toEqual({ ok: false, code: "ledger_invalid" });
      }
    }
  });

  test("the answer for a valid history does not depend on the order the rows arrive in", () => {
    const rows = [entry(ID_A, "one", 3), entry(ID_B, "two", 40), entry(ID_C, "three", 500)];
    for (const history of permutations(rows)) {
      expect(decideMigrationAgainstHistory(history, candidate(ID_B, "two"))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 3 });
      expect(decideMigrationAgainstHistory(history, candidate("20260110000000_n", "n"))).toEqual({ ok: true, decision: "apply", ledgerSize: 3 });
    }
  });

  test("a repeated seq is invalid in both input orders, even when the ids would increase along either order", () => {
    const a = entry(ID_A, "one", 7);
    const b = entry(ID_B, "two", 7);
    for (const history of [[a, b], [b, a]]) {
      for (const c of [candidate(ID_A, "one"), candidate(ID_B, "two"), candidate(ID_C, "three"), candidate("20250101000000_older", "o")]) {
        expect(decideMigrationAgainstHistory(history, c)).toEqual({ ok: false, code: "ledger_invalid" });
      }
    }
    // With a third row between them, in every order.
    for (const history of permutations([entry(ID_A, "one", 1), entry(ID_B, "two", 7), entry(ID_C, "three", 7)])) {
      expect(decideMigrationAgainstHistory(history, candidate("20260110000000_n", "n"))).toEqual({ ok: false, code: "ledger_invalid" });
    }
  });

  test("seq must be a canonical positive int8 decimal string, here exactly as in the database path; gaps stay fine", () => {
    for (const seq of ["0", "-1", "01", "1.0", " 1", "1 ", "+1", "1e2", "9223372036854775808", "", 5, null, undefined, 3n]) {
      const bad = { id: ID_A, checksum: sum("one"), seq } as unknown as LedgerEntry;
      expect(decideMigrationAgainstHistory([bad], candidate(ID_B, "two"))).toEqual({ ok: false, code: "ledger_invalid" });
    }
    const max = { id: ID_A, checksum: sum("one"), seq: "9223372036854775807" };
    expect(decideMigrationAgainstHistory([max], candidate(ID_B, "two"))).toEqual({ ok: true, decision: "apply", ledgerSize: 1 });
    expect(decideMigrationAgainstHistory([entry(ID_A, "one", 1), { id: ID_B, checksum: sum("two"), seq: "9223372036854775807" }], candidate(ID_C, "x"))).toMatchObject({ decision: "apply" });
  });

  test("a row with a non-canonical id, a short or mistyped checksum, or a repeated id is invalid", () => {
    const bad = (e: unknown) => decideMigrationAgainstHistory([e as LedgerEntry], candidate(ID_A, "one"));
    expect(bad({ id: "not-an-id", checksum: sum("x"), seq: "1" })).toEqual({ ok: false, code: "ledger_invalid" });
    expect(bad({ id: ID_B, checksum: Buffer.alloc(31), seq: "1" })).toEqual({ ok: false, code: "ledger_invalid" });
    expect(bad({ id: ID_B, checksum: Buffer.alloc(33), seq: "1" })).toEqual({ ok: false, code: "ledger_invalid" });
    expect(bad({ id: ID_B, checksum: Array.from(sum("x")), seq: "1" })).toEqual({ ok: false, code: "ledger_invalid" });
    expect(bad({ id: ID_B, checksum: sum("x").toString("hex"), seq: "1" })).toEqual({ ok: false, code: "ledger_invalid" });
    for (const junk of [null, undefined, 5, "x", true]) expect(bad(junk)).toEqual({ ok: false, code: "ledger_invalid" });
    expect(decideMigrationAgainstHistory([entry(ID_B, "a", 1), entry(ID_B, "a", 2)], candidate(ID_C, "c"))).toEqual({ ok: false, code: "ledger_invalid" });
  });

  test("the history must be an array; size is decided before any entry is looked at; entries are read once and copied", () => {
    for (const notArray of [null, undefined, {}, "abc", 5, new Set([entry(ID_A, "one", 1)])]) {
      expect(() => decideMigrationAgainstHistory(notArray as never, candidate(ID_A, "one"))).toThrow(TypeError);
    }
    const garbage = Array.from({ length: MAX_LEDGER_HISTORY + 1 }, () => null);
    expect(decideMigrationAgainstHistory(garbage as never, candidate(ID_A, "one"))).toEqual({ ok: false, code: "ledger_too_large" });

    let reads = 0;
    const counted = {
      get id() {
        reads++;
        return ID_A;
      },
      get checksum() {
        reads++;
        return sum("one");
      },
      get seq() {
        reads++;
        return "1";
      },
    };
    expect(decideMigrationAgainstHistory([counted], candidate(ID_A, "one"))).toMatchObject({ decision: "already_applied" });
    expect(reads).toBe(3);
  });

  test("bounded: exactly the maximum is readable, one more is too large, and a full ledger takes no apply", () => {
    const big = (n: number) =>
      Array.from({ length: n }, (_, i): LedgerEntry => ({ id: nthId(i), checksum: sum(String(i)), seq: String(i + 1) }));
    const full = big(MAX_LEDGER_HISTORY);
    expect(MAX_LEDGER_HISTORY).toBe(10_000);
    expect(decideMigrationAgainstHistory(full, candidate(full[5]?.id as string, "5"))).toMatchObject({ ok: true, decision: "already_applied", ledgerSize: 10_000 });
    expect(decideMigrationAgainstHistory(full, candidate(full[5]?.id as string, "x"))).toEqual({ ok: false, code: "migration_conflict" });
    expect(decideMigrationAgainstHistory(full, candidate("20300101000000_new", "n"))).toEqual({ ok: false, code: "ledger_full" });
    expect(decideMigrationAgainstHistory(big(MAX_LEDGER_HISTORY + 1), candidate("20300101000000_new", "n"))).toEqual({ ok: false, code: "ledger_too_large" });
    expect(decideMigrationAgainstHistory(big(MAX_LEDGER_HISTORY - 1), candidate("20300101000000_new", "n"))).toMatchObject({ decision: "apply" });
  });

  test("refuses a malformed candidate before looking at anything", () => {
    expect(() => decideMigrationAgainstHistory([], { id: "nope", checksum: sum("x") })).toThrow(RangeError);
    expect(() => decideMigrationAgainstHistory([], { id: ID_A, checksum: Buffer.alloc(31) })).toThrow(RangeError);
    expect(() => decideMigrationAgainstHistory([], { id: ID_A, checksum: new Uint8Array(10_000_000) })).toThrow(RangeError);
    for (const checksum of [Array.from(sum("x")), sum("x").toString("hex"), undefined, null, new ArrayBuffer(32)]) {
      expect(() => decideMigrationAgainstHistory([], { id: ID_A, checksum } as never)).toThrow(TypeError);
    }
    for (const c of [null, undefined, "x", 5]) expect(() => decideMigrationAgainstHistory([], c as never)).toThrow(TypeError);
  });

  test("the candidate is copied: changing the caller's buffer or object afterwards changes nothing", () => {
    const checksum = Buffer.from(sum("one"));
    const c = { id: ID_A, checksum };
    const history = [entry(ID_A, "one", 1)];
    expect(decideMigrationAgainstHistory(history, c)).toMatchObject({ decision: "already_applied" });
    checksum.fill(0);
    expect(decideMigrationAgainstHistory(history, candidate(ID_A, "one"))).toMatchObject({ decision: "already_applied" });
  });
});

type Call = { readonly sql: string; readonly params: readonly unknown[] };
type Answer = (call: Call) => { rows: unknown[] } | Error;

/** A scripted client: each query is answered by the next function; an unscripted query fails the test. */
function scripted(...answers: Answer[]): { client: LockClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      const call = { sql, params };
      calls.push(call);
      const answer = answers[calls.length - 1];
      if (answer === undefined) throw new Error("unexpected query");
      const result = answer(call);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as LockClient;
  return { client, calls };
}

const names = deriveDataNames(project(1));
/** Statement 1's answer: the session's search path. */
const searchPath = (value: unknown): Answer => () => ({ rows: [{ search_path: value }] });
const trustedPath = searchPath("pg_catalog, pg_temp");
const goodPreconditions = (over: Record<string, unknown> = {}): Answer => () => ({
  rows: [
    {
      isolation: "read committed",
      database_name: names.database,
      current_role_name: names.appRole,
      session_role_name: names.appRole,
      lock_held: true,
      ledger_visible: true,
      ...over,
    },
  ],
});
const ledgerRows = (...rows: Array<{ id: unknown; checksum_hex: unknown; seq: unknown }>): Answer => () => ({ rows });
const row = (id: string, text: string, seq: number) => ({ id, checksum_hex: sum(text).toString("hex"), seq: String(seq) });
const sqlError = (code: string): Answer => () => Object.assign(new Error("secret detail that must never surface"), { code });
/** The three answers a healthy session gives before the ledger rows. */
const healthy = (...rows: Array<{ id: unknown; checksum_hex: unknown; seq: unknown }>): Answer[] => [trustedPath, goodPreconditions(), ledgerRows(...rows)];

describe("decideMigrationFromLedger", () => {
  test("three fixed read-only statements in order: operator-free search-path probe, preconditions, one bounded ledger read", async () => {
    const { client, calls } = scripted(...healthy(row(ID_A, "one", 1)));
    expect(await decideMigrationFromLedger(client, project(1), candidate(ID_B, "two"))).toEqual({ ok: true, decision: "apply", ledgerSize: 1 });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.params).toEqual([]);
    expect(calls[0]?.sql).toContain("pg_catalog.current_setting('search_path')");
    const key = projectLockKey(project(1));
    expect(calls[1]?.params).toEqual([key.namespace >>> 0, key.key >>> 0, names.appRole]);
    expect(calls[2]?.params).toEqual([MAX_LEDGER_HISTORY + 1]);
    expect(calls[2]?.sql).toContain('FROM "manyforge"."migrations" AS m');
    expect(calls[2]?.sql).toContain("LIMIT $1::pg_catalog.int4");
    expect(calls[2]?.sql).not.toMatch(/ORDER BY/i);
  });

  test("the first statement has no operator, no unqualified name and no comparison, so it means the same under any search path", async () => {
    const { client, calls } = scripted(...healthy());
    await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"));
    const sql = (calls[0] as Call).sql;
    // Remove the string literals, then nothing but SELECT, one qualified call, one qualified cast and an alias may remain.
    const bare = sql.replace(/'[^']*'/g, "''");
    expect(bare).not.toMatch(/[=<>!+*\/|&~@#%^-]/);
    expect(bare).not.toMatch(/\b(?:AND|OR|NOT|IN|IS|ANY|ALL|LIKE|BETWEEN|EXISTS|CASE|WHERE|FROM|JOIN|LIMIT)\b/i);
    expect(bare).toMatch(/^SELECT pg_catalog\.current_setting\(''\)::pg_catalog\.text AS search_path$/);
    // The statements that do use operators come after it, and only when it answered the trusted path.
    expect(calls.slice(1).some((c) => /[=<>]/.test(c.sql))).toBe(true);
  });

  test("the SQL is constant text: one statement each, SELECT only, qualified, typed, never built from input", async () => {
    const run = async (id: string) => {
      const { client, calls } = scripted(...healthy());
      await decideMigrationFromLedger(client, project(1), candidate(id, "x"));
      return calls.map((c) => c.sql);
    };
    const first = await run(ID_A);
    expect(first).toHaveLength(3);
    expect(await run("20270101000000_something_else")).toEqual(first);
    for (const sql of first) {
      expect(sql.trimStart()).toMatch(/^SELECT\b/);
      expect(sql).not.toContain(";");
      expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|LOCK|SET|EXECUTE|CALL|DO|COPY|PREPARE|DISCARD|RESET|COMMIT|ROLLBACK|SAVEPOINT|BEGIN|NOTIFY|LISTEN)\b/i);
      expect(sql).not.toMatch(/\bpg_advisory/);
      // every function call is pg_catalog-qualified
      const functions = [...sql.matchAll(/(?<![\w."])([a-z_][a-z0-9_]*)\s*\(/g)].map((m) => m[1] as string);
      const allowed = new Set(["in", "exists", "select", "any", "array", "and", "not", "when", "case", "end", "as"]);
      for (const fn of functions) expect(allowed.has(fn)).toBe(true);
    }
    // every parameter is explicitly typed
    for (const sql of first) for (const m of sql.matchAll(/\$\d+(?!::)/g)) throw new Error(`untyped parameter ${m[0]}`);
  });

  test("the source never interpolates a value into SQL, and never runs tenant text", () => {
    const source = readFileSync(new URL("./migration-ledger.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/client\.query[<(]\s*`/);
    expect(source).not.toMatch(/\.query\(\s*[a-z]+\.sql/);
    expect(source).not.toMatch(/manyforge\.apply|pg_advisory|new Client|new Pool/);
  });

  test("an untrusted search path stops everything after the first statement: no operator-bearing SQL is ever sent", async () => {
    for (const value of ["public", '"$user", public', "pg_temp, pg_catalog", "pg_catalog", "pg_catalog, public", "pg_catalog, pg_temp, public", "pg_catalog pg_temp", "", undefined, null, 5]) {
      const { client, calls } = scripted(searchPath(value), goodPreconditions(), ledgerRows());
      expect(await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"))).toEqual({ ok: false, code: "ledger_precondition_failed" });
      expect(calls).toHaveLength(1);
    }
    const { client: none, calls } = scripted(() => ({ rows: [] }), goodPreconditions(), ledgerRows());
    expect(await decideMigrationFromLedger(none, project(1), candidate(ID_A, "x"))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    expect(calls).toHaveLength(1);
  });

  test("the usual spellings of the pinned path are trusted", async () => {
    for (const value of ["pg_catalog, pg_temp", "pg_catalog,pg_temp", " pg_catalog , pg_temp "]) {
      const { client, calls } = scripted(searchPath(value), goodPreconditions(), ledgerRows());
      expect(await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"))).toMatchObject({ ok: true, decision: "apply" });
      expect(calls).toHaveLength(3);
    }
  });

  test("each unmet precondition refuses without reading the ledger", async () => {
    for (const over of [
      { isolation: "repeatable read" },
      { isolation: "serializable" },
      { isolation: "read uncommitted" },
      { database_name: "mfd_00000000000000000000000000000002" },
      { current_role_name: names.ownerRole },
      { current_role_name: "postgres" },
      { session_role_name: "postgres" },
      { lock_held: false },
      { lock_held: null },
      { ledger_visible: false },
      { ledger_visible: null },
    ]) {
      const { client, calls } = scripted(trustedPath, goodPreconditions(over), ledgerRows());
      expect(await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"))).toEqual({ ok: false, code: "ledger_precondition_failed" });
      expect(calls).toHaveLength(2);
    }
    const { client, calls } = scripted(trustedPath, () => ({ rows: [] }), ledgerRows());
    expect(await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"))).toEqual({ ok: false, code: "ledger_precondition_failed" });
    expect(calls).toHaveLength(2);
  });

  test("decisions come from the rows read: already applied, conflict, out of order", async () => {
    const rows = [row(ID_A, "one", 1), row(ID_C, "three", 5)];
    const run = async (c: MigrationCandidate) => {
      const { client } = scripted(...healthy(...rows));
      return decideMigrationFromLedger(client, project(1), c);
    };
    expect(await run(candidate(ID_A, "one"))).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
    expect(await run(candidate(ID_A, "other"))).toEqual({ ok: false, code: "migration_conflict" });
    expect(await run(candidate(ID_B, "two"))).toEqual({ ok: false, code: "migration_out_of_order" });
    expect(await run(candidate("20260109000000_new", "n"))).toEqual({ ok: true, decision: "apply", ledgerSize: 2 });
  });

  test("validity and size take precedence over retry: an invalid or oversized ledger refuses even an id it records", async () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => row(nthId(i), String(i), i + 1));
    const dup = [row(ID_A, "one", 1), row(ID_B, "two", 1)];
    for (const [rows, code] of [
      [dup, "ledger_invalid"],
      [make(MAX_LEDGER_HISTORY + 1), "ledger_too_large"],
    ] as const) {
      const { client } = scripted(...healthy(...rows));
      expect(await decideMigrationFromLedger(client, project(1), candidate(rows[0]?.id as string, rows[0] === dup[0] ? "one" : "0"))).toEqual({ ok: false, code });
    }
  });

  test("a row the database projected as invalid (long id, odd checksum, odd seq) makes the history invalid, through the same seq rule as the pure path", async () => {
    const hex = sum("x").toString("hex");
    const bad: unknown[] = [
      { id: null, checksum_hex: hex, seq: "1" }, // id over 79 bytes is projected to NULL
      { id: ID_A, checksum_hex: null, seq: "1" }, // checksum not 32 bytes
      { id: ID_A, checksum_hex: "ZZ".repeat(32), seq: "1" },
      { id: ID_A, checksum_hex: hex.toUpperCase(), seq: "1" },
      { id: ID_A, checksum_hex: hex, seq: "-3" },
      { id: ID_A, checksum_hex: hex, seq: "0" },
      { id: ID_A, checksum_hex: hex, seq: "007" },
      { id: ID_A, checksum_hex: hex, seq: "9223372036854775808" },
      { id: ID_A, checksum_hex: hex, seq: 1 },
      { id: ID_A, checksum_hex: hex, seq: null },
      { id: "20260101000000_A", checksum_hex: hex, seq: "1" },
      null,
      "text",
    ];
    for (const r of bad) {
      const { client } = scripted(...healthy(r as never));
      expect(await decideMigrationFromLedger(client, project(1), candidate(ID_B, "x"))).toEqual({ ok: false, code: "ledger_invalid" });
    }
    // A repeated seq, in either row order, is invalid on the database path too.
    for (const rows of [[row(ID_A, "a", 4), row(ID_B, "b", 4)], [row(ID_B, "b", 4), row(ID_A, "a", 4)]]) {
      const { client } = scripted(...healthy(...rows));
      expect(await decideMigrationFromLedger(client, project(1), candidate(ID_C, "c"))).toEqual({ ok: false, code: "ledger_invalid" });
    }
  });

  test("more rows than the bound is ledger_too_large; exactly the bound is read", async () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => row(nthId(i), String(i), i + 1));
    {
      const { client } = scripted(...healthy(...make(MAX_LEDGER_HISTORY + 1)));
      expect(await decideMigrationFromLedger(client, project(1), candidate("20300101000000_new", "n"))).toEqual({ ok: false, code: "ledger_too_large" });
    }
    {
      const { client } = scripted(...healthy(...make(MAX_LEDGER_HISTORY)));
      expect(await decideMigrationFromLedger(client, project(1), candidate(nthId(3), "3"))).toMatchObject({ ok: true, decision: "already_applied" });
    }
    {
      const { client } = scripted(...healthy(...make(MAX_LEDGER_HISTORY)));
      expect(await decideMigrationFromLedger(client, project(1), candidate("20300101000000_new", "n"))).toEqual({ ok: false, code: "ledger_full" });
    }
  });

  test("a failing query is ledger_read_failed with the SQLSTATE only, never the message, whichever statement fails", async () => {
    for (const answers of [[sqlError("25P02")], [trustedPath, sqlError("42501")], [trustedPath, goodPreconditions(), sqlError("42P01")]]) {
      const { client } = scripted(...answers);
      const result = await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"));
      expect(result).toMatchObject({ ok: false, code: "ledger_read_failed" });
      expect((result as { errorCode?: string }).errorCode).toMatch(/^[0-9A-Z]{5}$/);
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    const { client } = scripted(() => new Error("no code at all"));
    expect(await decideMigrationFromLedger(client, project(1), candidate(ID_A, "x"))).toEqual({ ok: false, code: "ledger_read_failed" });
    const { client: odd } = scripted(trustedPath, goodPreconditions(), () => ({ rows: undefined as unknown as unknown[] }));
    expect(await decideMigrationFromLedger(odd, project(1), candidate(ID_A, "x"))).toEqual({ ok: false, code: "ledger_read_failed" });
  });

  test("an error in our own code is never reported as a database error", async () => {
    // A result row whose field throws while it is being converted: the failure is in the conversion, not in a query.
    const boom = new Error("conversion bug");
    const poisoned = { id: ID_A, checksum_hex: sum("x").toString("hex"), get seq(): string { throw boom; } };
    const { client } = scripted(...healthy(poisoned as never));
    await expect(decideMigrationFromLedger(client, project(1), candidate(ID_B, "x"))).rejects.toBe(boom);
    // The same bug in the precondition row.
    const poisonedPre: Answer = () => ({ rows: [{ get isolation(): string { throw boom; } }] });
    const { client: pre } = scripted(trustedPath, poisonedPre);
    await expect(decideMigrationFromLedger(pre, project(1), candidate(ID_A, "x"))).rejects.toBe(boom);
  });

  test("programming errors throw before any query", async () => {
    const { client, calls } = scripted();
    await expect(decideMigrationFromLedger(client, "prj_nope", candidate(ID_A, "x"))).rejects.toThrow();
    await expect(decideMigrationFromLedger(client, project(1), { id: "bad", checksum: sum("x") })).rejects.toThrow(RangeError);
    await expect(decideMigrationFromLedger(client, project(1), { id: ID_A, checksum: Buffer.alloc(5) })).rejects.toThrow(RangeError);
    await expect(decideMigrationFromLedger(client, project(1), { id: ID_A, checksum: "abc" } as never)).rejects.toThrow(TypeError);
    await expect(decideMigrationFromLedger(client, project(1), null as never)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  test("the candidate's fields are read exactly once each, on entry", async () => {
    const reads = { id: 0, checksum: 0 };
    const real = candidate(ID_A, "one");
    const spied = {
      get id() {
        reads.id++;
        return real.id;
      },
      get checksum() {
        reads.checksum++;
        return real.checksum;
      },
    };
    const { client } = scripted(...healthy(row(ID_A, "one", 1)));
    expect(await decideMigrationFromLedger(client, project(1), spied)).toMatchObject({ decision: "already_applied" });
    expect(reads).toEqual({ id: 1, checksum: 1 });
  });

  test("a getter that answers differently on later reads only ever has its first answer used", async () => {
    let n = 0;
    const flipping = {
      get id() {
        return n++ === 0 ? ID_A : "garbage";
      },
      get checksum() {
        return n++ === 1 ? sum("one") : new Uint8Array(3);
      },
    };
    const { client } = scripted(...healthy(row(ID_A, "one", 1)));
    expect(await decideMigrationFromLedger(client, project(1), flipping)).toMatchObject({ decision: "already_applied" });
  });

  test("changing the candidate while queries are pending changes nothing: the decision uses the entry-time copy", async () => {
    const checksum = Buffer.from(sum("one"));
    const live = { id: ID_A as string, checksum: checksum as Uint8Array };
    const mutate: Answer = () => {
      // While the first query is pending: overwrite the buffer's bytes and re-point both fields.
      checksum.fill(0);
      live.id = ID_C;
      live.checksum = new Uint8Array(32);
      return { rows: [{ search_path: "pg_catalog, pg_temp" }] };
    };
    const { client } = scripted(mutate, goodPreconditions(), ledgerRows(row(ID_A, "one", 1), row(ID_B, "two", 2)));
    expect(await decideMigrationFromLedger(client, project(1), live)).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
    expect(live.id).toBe(ID_C); // the mutation really happened
    expect(checksum.every((b) => b === 0)).toBe(true);

    // And mutating during the last query, which is where the decision is made, is equally harmless.
    const checksum2 = Buffer.from(sum("two"));
    const live2 = { id: ID_B as string, checksum: checksum2 as Uint8Array };
    const mutateLate: Answer = () => {
      checksum2.fill(7);
      live2.id = "bad";
      return { rows: [row(ID_A, "one", 1), row(ID_B, "two", 2)] };
    };
    const { client: late } = scripted(trustedPath, goodPreconditions(), mutateLate);
    expect(await decideMigrationFromLedger(late, project(1), live2)).toEqual({ ok: true, decision: "already_applied", ledgerSize: 2 });
  });
});
