import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { captureLedgerBaseline, verifyLedgerDelta, type LedgerBaseline } from "./ledger-delta";
import { MAX_LEDGER_HISTORY, canonicalMigrationId, migrationChecksum } from "./migration-ledger";
import { deriveDataNames } from "./names";
import type { LockClient } from "./project-lock";

const PROJECT = "prj_00000001-0000-4000-8000-000000000000";
const names = deriveDataNames(PROJECT);

type Call = { readonly sql: string; readonly params: readonly unknown[] };
type Answer = { rows: unknown[] } | Error;
function scripted(...answers: Answer[]): { client: LockClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      calls.push({ sql, params });
      const answer = answers[calls.length - 1];
      if (answer === undefined) throw new Error("unexpected query");
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as LockClient;
  return { client, calls };
}
const sqlError = (code: string) => Object.assign(new Error("secret detail that must never surface"), { code });
const path: Answer = { rows: [{ search_path: "pg_catalog, pg_temp" }] };
const state = (over: Record<string, unknown> = {}): Answer => ({
  rows: [{ current_role_name: names.appRole, session_role_name: names.appRole, database_name: names.database, isolation: "read committed", read_only: "off", lock_held: true, ...over }],
});

/** The digest definition, in JS: sha256 of the row digests (hex), ordered by seq then digest, each row digest sha256(id 0 checksum 0 seq). */
function digestOf(rows: ReadonlyArray<{ id: string; checksum: Buffer; seq: string }>): string {
  const hashes = rows
    .map((row) => ({ seq: BigInt(row.seq), h: createHash("sha256").update(Buffer.concat([Buffer.from(row.id, "utf8"), Buffer.from([0]), row.checksum, Buffer.from([0]), Buffer.from(row.seq, "utf8")])).digest("hex") }))
    .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
  return createHash("sha256").update(hashes.map((x) => x.h).join(""), "utf8").digest("hex");
}

const ID_A = canonicalMigrationId({ plannedAt: new Date(Date.UTC(2026, 0, 1)), name: "a" });
const ID_B = canonicalMigrationId({ plannedAt: new Date(Date.UTC(2026, 0, 2)), name: "b" });
const sumA = migrationChecksum("create table a (id int);");
const sumB = migrationChecksum("create table b (id int);");
const EMPTY = digestOf([]);

/** A summary row as the SQL returns it. */
const summary = (over: Record<string, unknown> = {}): Answer => ({
  rows: [{ total: 0, malformed: 0, others: 0, others_max_seq: null, others_digest: EMPTY, candidate_rows: 0, candidate_checksum_hex: null, candidate_seq: null, ...over }],
});
const proved = (answer: Answer) => scripted(path, state(), answer);

const baselineA: LedgerBaseline = { count: 1, maxSeq: "5", digest: digestOf([{ id: ID_A, checksum: sumA, seq: "5" }]) };
/** After the platform's insert of B on top of baselineA. */
const afterB = (over: Record<string, unknown> = {}): Answer =>
  summary({ total: 2, others: 1, others_max_seq: "5", others_digest: baselineA.digest, candidate_rows: 1, candidate_checksum_hex: sumB.toString("hex"), candidate_seq: "6", ...over });
const candidateB = { id: ID_B, checksum: sumB };

describe("captureLedgerBaseline", () => {
  test("one proved session, one read-only statement with no candidate and the bound as parameters; returns a frozen baseline", async () => {
    const { client, calls } = proved(summary({ total: 1, others: 1, others_max_seq: "5", others_digest: baselineA.digest }));
    const result = await captureLedgerBaseline(client, PROJECT);
    expect(result).toEqual({ ok: true, baseline: baselineA });
    expect(Object.isFrozen((result as { baseline: LedgerBaseline }).baseline)).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.params).toEqual([null, MAX_LEDGER_HISTORY + 1]);
    expect(calls[2]?.sql).toMatch(/^WITH r AS/);
  });

  test("an empty ledger has a zero count, no maxSeq and the digest of nothing", async () => {
    const result = await captureLedgerBaseline(proved(summary()).client, PROJECT);
    expect(result).toEqual({ ok: true, baseline: { count: 0, maxSeq: null, digest: EMPTY } });
    expect(EMPTY).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("refuses a ledger that is too large, has a malformed row, or whose answer cannot be read", async () => {
    expect(await captureLedgerBaseline(proved(summary({ total: MAX_LEDGER_HISTORY + 1, others: MAX_LEDGER_HISTORY + 1 })).client, PROJECT)).toEqual({ ok: false, code: "ledger_delta_too_large" });
    expect(await captureLedgerBaseline(proved(summary({ total: 1, malformed: 1, others: 1 })).client, PROJECT)).toEqual({ ok: false, code: "ledger_delta_invalid" });
    for (const bad of [
      { total: "1" },
      { total: -1 },
      { total: 1.5 },
      { others_digest: "xyz" },
      { others_digest: null },
      { others_digest: EMPTY.toUpperCase() },
      { others_max_seq: "0" },
      { others_max_seq: "05" },
      { others_max_seq: -1 },
      { others_max_seq: undefined },
      { candidate_seq: "x" },
      { candidate_checksum_hex: "ab" },
    ]) {
      expect({ bad, result: await captureLedgerBaseline(proved(summary(bad)).client, PROJECT) }).toEqual({ bad, result: { ok: false, code: "ledger_delta_invalid" } });
    }
    for (const answer of [{ rows: [] }, { rows: undefined }, { rows: [null] }] as unknown as Answer[]) {
      expect(await captureLedgerBaseline(proved(answer).client, PROJECT)).toEqual({ ok: false, code: "ledger_delta_invalid" });
    }
  });

  test("a session that was not proved is a precondition failure and the ledger is not read; a failing query keeps only its SQLSTATE", async () => {
    for (const answers of [[{ rows: [{ search_path: "public" }] }], [path, state({ session_role_name: "postgres" })], [path, state({ lock_held: false })], [path, state({ read_only: "on" })]] as Answer[][]) {
      const { client, calls } = scripted(...answers);
      expect(await captureLedgerBaseline(client, PROJECT)).toEqual({ ok: false, code: "ledger_delta_precondition_failed" });
      expect(calls.length).toBeLessThanOrEqual(2);
    }
    for (const answers of [[sqlError("57014")], [path, sqlError("57014")], [path, state(), sqlError("57014")]] as Answer[][]) {
      const result = await captureLedgerBaseline(scripted(...answers).client, PROJECT);
      expect(result).toEqual({ ok: false, code: "ledger_delta_query_failed", errorCode: "57014" });
      expect(JSON.stringify(result)).not.toContain("secret");
    }
  });
});

describe("verifyLedgerDelta", () => {
  test("baseline plus exactly the candidate's row, with a higher seq, passes; the candidate is the parameter", async () => {
    const { client, calls } = proved(afterB());
    expect(await verifyLedgerDelta(client, PROJECT, baselineA, candidateB)).toEqual({ ok: true, ledgerSize: 2 });
    expect(calls[2]?.params).toEqual([ID_B, MAX_LEDGER_HISTORY + 1]);
  });

  test("the first row of an empty ledger passes", async () => {
    const empty: LedgerBaseline = { count: 0, maxSeq: null, digest: EMPTY };
    const answer = summary({ total: 1, others: 0, candidate_rows: 1, candidate_checksum_hex: sumB.toString("hex"), candidate_seq: "1" });
    expect(await verifyLedgerDelta(proved(answer).client, PROJECT, empty, candidateB)).toEqual({ ok: true, ledgerSize: 1 });
  });

  test("any other change refuses with its own fixed code", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      // a baseline row removed, added to, or altered (count or digest differs), or a second row appeared
      [{ others: 0, others_max_seq: null, others_digest: EMPTY, total: 1 }, "ledger_delta_baseline_changed"],
      [{ others: 2, total: 3 }, "ledger_delta_baseline_changed"],
      [{ others_digest: digestOf([{ id: ID_A, checksum: sumB, seq: "5" }]) }, "ledger_delta_baseline_changed"],
      [{ others_max_seq: "7" }, "ledger_delta_baseline_changed"],
      // the candidate is absent, duplicated, or recorded with another checksum
      [{ candidate_rows: 0, candidate_checksum_hex: null, candidate_seq: null, total: 1 }, "ledger_delta_candidate_missing"],
      [{ candidate_rows: 2 }, "ledger_delta_candidate_mismatch"],
      [{ candidate_checksum_hex: sumA.toString("hex") }, "ledger_delta_candidate_mismatch"],
      [{ candidate_checksum_hex: null }, "ledger_delta_candidate_mismatch"],
      // its seq is not above every baseline seq (ids would no longer increase along seq)
      [{ candidate_seq: "5" }, "ledger_delta_seq_not_after_baseline"],
      [{ candidate_seq: "4" }, "ledger_delta_seq_not_after_baseline"],
      [{ candidate_seq: null }, "ledger_delta_seq_not_after_baseline"],
      // unreadable
      [{ malformed: 1 }, "ledger_delta_invalid"],
      [{ total: MAX_LEDGER_HISTORY + 1 }, "ledger_delta_too_large"],
    ];
    for (const [over, code] of cases) {
      expect({ over, result: await verifyLedgerDelta(proved(afterB(over)).client, PROJECT, baselineA, candidateB) }).toEqual({ over, result: { ok: false, code } as never });
    }
  });

  test("the ordering of the checks: a changed baseline wins over a bad candidate, which wins over a bad seq", async () => {
    expect(await verifyLedgerDelta(proved(afterB({ others: 2, candidate_rows: 0 })).client, PROJECT, baselineA, candidateB)).toMatchObject({ code: "ledger_delta_baseline_changed" });
    expect(await verifyLedgerDelta(proved(afterB({ candidate_checksum_hex: sumA.toString("hex"), candidate_seq: "1" })).client, PROJECT, baselineA, candidateB)).toMatchObject({ code: "ledger_delta_candidate_mismatch" });
  });

  test("seq comparison is numeric on the full 64-bit range, never on text or a JS number", async () => {
    const big: LedgerBaseline = { count: 1, maxSeq: "9007199254740993", digest: baselineA.digest };
    const answer = (seq: string) => afterB({ others_max_seq: "9007199254740993", candidate_seq: seq });
    expect(await verifyLedgerDelta(proved(answer("9007199254740994")).client, PROJECT, big, candidateB)).toEqual({ ok: true, ledgerSize: 2 });
    expect(await verifyLedgerDelta(proved(answer("9007199254740992")).client, PROJECT, big, candidateB)).toMatchObject({ code: "ledger_delta_seq_not_after_baseline" });
    // "10" > "9" numerically though not as text
    const nine: LedgerBaseline = { count: 1, maxSeq: "9", digest: baselineA.digest };
    expect(await verifyLedgerDelta(proved(afterB({ others_max_seq: "9", candidate_seq: "10" })).client, PROJECT, nine, candidateB)).toEqual({ ok: true, ledgerSize: 2 });
  });

  test("the checksum comparison is on bytes: case, length and content differences all refuse", async () => {
    for (const hex of [sumB.toString("hex").toUpperCase(), sumB.toString("hex").slice(0, 62), `${sumB.toString("hex")}00`, "0".repeat(64)]) {
      const result = await verifyLedgerDelta(proved(afterB({ candidate_checksum_hex: hex })).client, PROJECT, baselineA, candidateB);
      expect({ hex, ok: result.ok }).toEqual({ hex, ok: false });
    }
  });

  test("a session that was not proved is a precondition failure before the ledger is read; a failing query keeps only its SQLSTATE", async () => {
    for (const answers of [[{ rows: [{ search_path: "public" }] }], [path, state({ current_role_name: names.ownerRole })], [path, state({ lock_held: false })]] as Answer[][]) {
      const { client, calls } = scripted(...answers);
      expect(await verifyLedgerDelta(client, PROJECT, baselineA, candidateB)).toEqual({ ok: false, code: "ledger_delta_precondition_failed" });
      expect(calls.length).toBeLessThanOrEqual(2);
    }
    const result = await verifyLedgerDelta(proved(sqlError("40001")).client, PROJECT, baselineA, candidateB);
    expect(result).toEqual({ ok: false, code: "ledger_delta_query_failed", errorCode: "40001" });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test("a baseline or candidate no caller could build throws before any query", async () => {
    const badBaselines: unknown[] = [
      null,
      undefined,
      "x",
      { count: -1, maxSeq: null, digest: EMPTY },
      { count: 1.5, maxSeq: "1", digest: EMPTY },
      { count: MAX_LEDGER_HISTORY + 1, maxSeq: "1", digest: EMPTY },
      { count: 1, maxSeq: null, digest: EMPTY },
      { count: 0, maxSeq: "1", digest: EMPTY },
      { count: 1, maxSeq: "0", digest: EMPTY },
      { count: 1, maxSeq: "01", digest: EMPTY },
      { count: 1, maxSeq: 1, digest: EMPTY },
      { count: 1, maxSeq: "1", digest: "abc" },
      { count: 1, maxSeq: "1", digest: EMPTY.toUpperCase() },
      { count: "1", maxSeq: "1", digest: EMPTY },
    ];
    for (const baseline of badBaselines) {
      const { client, calls } = scripted();
      await expect(verifyLedgerDelta(client, PROJECT, baseline as LedgerBaseline, candidateB)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    }
    const badCandidates: unknown[] = [
      null,
      { id: "not-canonical", checksum: sumB },
      { id: ID_B.toUpperCase(), checksum: sumB },
      { id: ID_B, checksum: sumB.subarray(0, 31) },
      { id: ID_B, checksum: Buffer.alloc(33) },
      { id: ID_B, checksum: "00".repeat(32) },
      { id: ID_B },
    ];
    for (const candidate of badCandidates) {
      const { client, calls } = scripted();
      await expect(verifyLedgerDelta(client, PROJECT, baselineA, candidate as never)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    }
    await expect(verifyLedgerDelta(scripted().client, "prj_x", baselineA, candidateB)).rejects.toThrow();
  });

  test("the baseline and the candidate are each read once and copied: mutating them while the query is pending changes nothing", async () => {
    let reads = 0;
    const baseline = {
      get count() {
        reads++;
        return 1;
      },
      get maxSeq() {
        reads++;
        return "5";
      },
      get digest() {
        reads++;
        return baselineA.digest;
      },
    };
    const checksum = Buffer.from(sumB);
    const candidate = {
      get id() {
        reads++;
        return ID_B;
      },
      checksum,
    };
    const answers: Answer[] = [path, state(), afterB()];
    const calls: Call[] = [];
    const client = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        calls.push({ sql, params });
        checksum.fill(0); // the caller scribbles over its own buffer while the platform waits
        return answers[calls.length - 1] as { rows: unknown[] };
      },
    } as unknown as LockClient;
    expect(await verifyLedgerDelta(client, PROJECT, baseline, candidate)).toEqual({ ok: true, ledgerSize: 2 });
    expect(reads).toBe(4);
  });
});

describe("the digest definition", () => {
  test("is order-independent over rows, and sensitive to id, checksum, seq, a missing row and an extra row", () => {
    const a = { id: ID_A, checksum: sumA, seq: "5" };
    const b = { id: ID_B, checksum: sumB, seq: "6" };
    expect(digestOf([a, b])).toBe(digestOf([b, a]));
    for (const changed of [{ ...a, id: ID_B }, { ...a, checksum: sumB }, { ...a, seq: "7" }]) expect(digestOf([changed, b])).not.toBe(digestOf([a, b]));
    expect(digestOf([a])).not.toBe(digestOf([a, b]));
    expect(digestOf([a])).not.toBe(EMPTY);
  });
});

describe("the statement", () => {
  const source = readFileSync(new URL("./ledger-delta.ts", import.meta.url), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("is one read-only SELECT with qualified functions, typed parameters, no backslash and no setting-dependent output", async () => {
    const { client, calls } = proved(summary());
    await captureLedgerBaseline(client, PROJECT);
    const sql = (calls[2] as Call).sql;
    const stripped = sql.replace(/'(?:[^']|'')*'/g, "''");
    expect(stripped).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|SET|COMMIT|ROLLBACK|LOCK|INTO)\b/i);
    expect(stripped).not.toContain(";");
    expect(sql).not.toContain("\\");
    expect(stripped.match(/\$\d+(?!::)/g)).toBeNull();
    expect(sql).toContain('FROM "manyforge"."migrations"');
    const keywords = new Set(["AS", "FILTER", "COALESCE", "ORDER", "WHERE", "LIMIT", "CASE", "WHEN", "THEN", "AND", "OR", "NOT", "IN"]);
    for (const match of stripped.matchAll(/(?<![\w."])(?:(pg_catalog)\.)?([a-z_][a-z0-9_]*)\s*\(/gi)) {
      if (match[1] === undefined) expect({ word: match[2], allowed: keywords.has((match[2] as string).toUpperCase()) }).toEqual({ word: match[2], allowed: true });
    }
    // The separator is `decode('00', 'hex')`, not a backslash literal that depends on standard_conforming_strings.
    expect(sql).toContain("pg_catalog.decode('00', 'hex')");
  });

  test("the source never interpolates a value into SQL, writes, or ends a transaction", () => {
    expect(code).not.toMatch(/client\.query[<(]\s*[`"']/);
    expect(code).not.toMatch(/\bINSERT\b|\bUPDATE\b|\bDELETE\b|COMMIT|ROLLBACK|new Client|new Pool|manyforge\.apply/);
    // The only interpolations are module constants (byte lengths), never a value that arrives at run time.
    for (const match of code.matchAll(/\$\{([^}]*)\}/g)) expect(match[1]).toMatch(/^String\([A-Z_]+\)$/);
  });
});
