import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { InvalidProjectIdError, deriveDataNames } from "./names";
import { projectLockKey, type LockClient } from "./project-lock";
import {
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
  MAX_MIGRATION_TIMEOUT_MS,
  PINNED_CONSTRAINT_EXCLUSION,
  restoreSessionDiscipline,
  verifyDisciplinedSession,
} from "./session-discipline";

const PROJECT = "prj_00000001-0000-4000-8000-000000000000";
const names = deriveDataNames(PROJECT);

type Call = { readonly sql: string; readonly params: readonly unknown[] };
type Answer = { rows: unknown[] } | Error;

/** A scripted client: query i is answered by answers[i]; a query beyond the script fails the test. */
function scripted(...answers: Array<Answer | ((call: Call) => Answer)>): { client: LockClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      const call = { sql, params };
      calls.push(call);
      const entry = answers[calls.length - 1];
      if (entry === undefined) throw new Error("unexpected query");
      const answer = typeof entry === "function" ? entry(call) : entry;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as LockClient;
  return { client, calls };
}
const sqlError = (code: string) => Object.assign(new Error("secret detail that must never surface"), { code });

const who = (name: string = names.appRole): Answer => ({ rows: [{ session_role_name: name }] });
const ok: Answer = { rows: [] };
const path = (value: unknown): Answer => ({ rows: [{ search_path: value }] });
const PINNED = "pg_catalog, pg_temp";
const state = (over: Record<string, unknown> = {}): Answer => ({
  rows: [
    {
      current_role_name: names.appRole,
      session_role_name: names.appRole,
      database_name: names.database,
      isolation: "read committed",
      read_only: "off",
      statement_timeout_ms: "60000",
      lock_timeout_ms: "5000",
      constraint_exclusion: "off",
      lock_held: true,
      ...over,
    },
  ],
});

describe("verifyDisciplinedSession", () => {
  test("two read-only statements: the operator-free path read, then the state with the project's lock key", async () => {
    const { client, calls } = scripted(path(PINNED), state());
    expect(await verifyDisciplinedSession(client, PROJECT)).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toBe("SELECT pg_catalog.current_setting('search_path')::pg_catalog.text AS search_path");
    const { namespace, key } = projectLockKey(PROJECT);
    expect(calls[1]?.params).toEqual([namespace >>> 0, key >>> 0]);
    for (const call of calls) expect(call.sql).toMatch(/^SELECT\s/);
  });

  test("the search path must be exactly `pg_catalog, pg_temp`, and then no later statement is sent", async () => {
    for (const bad of ["public", "pg_catalog", "pg_temp, pg_catalog", "pg_catalog, pg_temp, public", "public, pg_catalog, pg_temp", "", null, undefined, 7, '"$user", public']) {
      const { client, calls } = scripted(path(bad), state());
      expect(await verifyDisciplinedSession(client, PROJECT)).toEqual({ ok: false, code: "session_search_path_untrusted" });
      expect(calls).toHaveLength(1);
    }
    for (const good of ["pg_catalog, pg_temp", "pg_catalog,pg_temp", " pg_catalog , pg_temp "]) {
      expect(await verifyDisciplinedSession(scripted(path(good), state()).client, PROJECT)).toEqual({ ok: true });
    }
  });

  test("every identity, transaction and lock condition has its own fixed code, in that order of precedence", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ current_role_name: names.anonRole }, "session_identity_mismatch"],
      [{ current_role_name: "postgres" }, "session_identity_mismatch"],
      [{ session_role_name: "postgres" }, "session_identity_mismatch"],
      [{ session_role_name: names.ownerRole }, "session_identity_mismatch"],
      [{ database_name: "postgres" }, "session_identity_mismatch"],
      [{ database_name: deriveDataNames("prj_00000002-0000-4000-8000-000000000000").database }, "session_identity_mismatch"],
      [{ isolation: "repeatable read" }, "session_transaction_unsafe"],
      [{ isolation: "serializable" }, "session_transaction_unsafe"],
      [{ read_only: "on" }, "session_transaction_unsafe"],
      [{ lock_held: false }, "session_lock_not_held"],
      [{ lock_held: "true" }, "session_lock_not_held"],
      [{ lock_held: null }, "session_lock_not_held"],
      [{ isolation: "serializable", lock_held: false }, "session_transaction_unsafe"],
      [{ current_role_name: "postgres", isolation: "serializable", lock_held: false }, "session_identity_mismatch"],
    ];
    for (const [over, code] of cases) {
      expect({ over, result: await verifyDisciplinedSession(scripted(path(PINNED), state(over)).client, PROJECT) }).toEqual({ over, result: { ok: false, code } as never });
    }
  });

  test("a missing, empty or malformed answer fails closed", async () => {
    for (const answer of [{ rows: [] }, { rows: [null] }, { rows: ["x"] }, { rows: undefined }, {}] as unknown as Answer[]) {
      expect(await verifyDisciplinedSession(scripted(path(PINNED), answer).client, PROJECT)).toMatchObject({ ok: false, code: "session_identity_mismatch" });
    }
    expect(await verifyDisciplinedSession(scripted({ rows: [] }, state()).client, PROJECT)).toEqual({ ok: false, code: "session_search_path_untrusted" });
  });

  test("a failing query is a fixed code with the SQLSTATE only, never the message", async () => {
    for (const [answers, code] of [
      [[sqlError("57014")], "57014"],
      [[path(PINNED), sqlError("25P02")], "25P02"],
    ] as const) {
      const result = await verifyDisciplinedSession(scripted(...answers).client, PROJECT);
      expect(result).toEqual({ ok: false, code: "session_statement_failed", errorCode: code });
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    expect(await verifyDisciplinedSession(scripted(new Error("no code")).client, PROJECT)).toEqual({ ok: false, code: "session_statement_failed" });
  });

  test("a project id that is not canonical throws before any query", async () => {
    const { client, calls } = scripted();
    await expect(verifyDisciplinedSession(client, "prj_x")).rejects.toThrow(InvalidProjectIdError);
    expect(calls).toHaveLength(0);
  });
});

/** The answers of a clean restore: the session probe, nine statements, the path read-back, the state. */
const nine: Answer[] = [ok, ok, ok, ok, ok, ok, ok, ok, ok];
const clean = (over: Record<string, unknown> = {}): Answer[] => [who(), ...nine, path(PINNED), state(over)];

describe("restoreSessionDiscipline", () => {
  test("sends exactly: the session probe, the three pins, SET CONSTRAINTS, RESET ROLE, the three pins again, SET LOCAL search_path, the path read-back, the state", async () => {
    const { client, calls } = scripted(...clean());
    expect(await restoreSessionDiscipline(client, PROJECT)).toEqual({ ok: true });
    const statementTimeout = "SELECT pg_catalog.set_config('statement_timeout', $1::pg_catalog.text, true)";
    const lockTimeout = "SELECT pg_catalog.set_config('lock_timeout', $1::pg_catalog.text, true)";
    const exclusion = "SELECT pg_catalog.set_config('constraint_exclusion', $1::pg_catalog.text, true)";
    expect(calls.map((call) => call.sql)).toEqual([
      "SELECT session_user::pg_catalog.text AS session_role_name",
      statementTimeout, // pinned before the tenant code that SET CONSTRAINTS runs
      lockTimeout,
      exclusion,
      "SET CONSTRAINTS ALL IMMEDIATE",
      "RESET ROLE",
      statementTimeout, // and again: that code may have changed them
      lockTimeout,
      exclusion,
      "SET LOCAL search_path = pg_catalog, pg_temp",
      "SELECT pg_catalog.current_setting('search_path')::pg_catalog.text AS search_path",
      expect.stringContaining("current_user::pg_catalog.text AS current_role_name"),
    ] as string[]);
    // Transaction-local (is_local = true), typed text parameters, both times.
    for (const i of [1, 6]) expect(calls[i]?.params).toEqual([String(DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS)]);
    for (const i of [2, 7]) expect(calls[i]?.params).toEqual([String(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS)]);
    for (const i of [3, 8]) expect(calls[i]?.params).toEqual([PINNED_CONSTRAINT_EXCLUSION]);
    expect(PINNED_CONSTRAINT_EXCLUSION).toBe("off");
  });

  test("the timeouts are the caller's, bounded: integers from 1 to the maximum; anything else throws before any query", async () => {
    const { client, calls } = scripted(...clean({ statement_timeout_ms: "1234", lock_timeout_ms: "56" }));
    expect(await restoreSessionDiscipline(client, PROJECT, { statementTimeoutMs: 1234, lockTimeoutMs: 56 })).toEqual({ ok: true });
    for (const i of [1, 6]) expect(calls[i]?.params).toEqual(["1234"]);
    for (const i of [2, 7]) expect(calls[i]?.params).toEqual(["56"]);
    const edge = scripted(...clean({ statement_timeout_ms: String(MAX_MIGRATION_TIMEOUT_MS), lock_timeout_ms: "1" }));
    expect(await restoreSessionDiscipline(edge.client, PROJECT, { statementTimeoutMs: MAX_MIGRATION_TIMEOUT_MS, lockTimeoutMs: 1 })).toEqual({ ok: true });
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, MAX_MIGRATION_TIMEOUT_MS + 1, "5", null, 2 ** 31]) {
      for (const key of ["statementTimeoutMs", "lockTimeoutMs"] as const) {
        const { client: c, calls: made } = scripted();
        await expect(restoreSessionDiscipline(c, PROJECT, { [key]: bad as number })).rejects.toThrow(RangeError);
        expect(made).toHaveLength(0);
      }
    }
  });

  test("the verification compares what the session reports with what was pinned, in milliseconds as text", async () => {
    for (const over of [{ statement_timeout_ms: "0" }, { statement_timeout_ms: "60001" }, { lock_timeout_ms: "0" }, { lock_timeout_ms: "5001" }, { statement_timeout_ms: null }, { lock_timeout_ms: 5000 }]) {
      expect({ over, result: await restoreSessionDiscipline(scripted(...clean(over)).client, PROJECT) }).toEqual({ over, result: { ok: false, code: "session_timeout_mismatch" } });
    }
    // Precedence: identity and transaction state first, then the timeouts, then the lock.
    expect(await restoreSessionDiscipline(scripted(...clean({ statement_timeout_ms: "0", isolation: "serializable" })).client, PROJECT)).toEqual({ ok: false, code: "session_transaction_unsafe" });
    expect(await restoreSessionDiscipline(scripted(...clean({ statement_timeout_ms: "0", lock_held: false })).client, PROJECT)).toEqual({ ok: false, code: "session_timeout_mismatch" });
  });

  test("constraint_exclusion must read back `off`: anything else is session_planner_setting_mismatch (after the timeouts, before the lock)", async () => {
    for (const value of ["on", "partition", "", null, "OFF"]) {
      expect({ value, result: await restoreSessionDiscipline(scripted(...clean({ constraint_exclusion: value })).client, PROJECT) }).toEqual({ value, result: { ok: false, code: "session_planner_setting_mismatch" } });
    }
    expect(await restoreSessionDiscipline(scripted(...clean({ constraint_exclusion: "on", statement_timeout_ms: "0" })).client, PROJECT)).toEqual({ ok: false, code: "session_timeout_mismatch" });
    expect(await restoreSessionDiscipline(scripted(...clean({ constraint_exclusion: "on", lock_held: false })).client, PROJECT)).toEqual({ ok: false, code: "session_planner_setting_mismatch" });
    // The standalone proof without expected values does not judge it (the baseline is read before the restore).
    expect(await verifyDisciplinedSession(scripted({ rows: [{ search_path: PINNED }] }, state({ constraint_exclusion: "partition" })).client, PROJECT)).toEqual({ ok: true });
  });

  test("the probes that run before the path is pinned contain no operator and no unqualified name", async () => {
    const { client, calls } = scripted(...clean());
    await restoreSessionDiscipline(client, PROJECT);
    for (const call of [calls[0], calls[1], calls[2], calls[3], calls[6], calls[7], calls[8], calls[10]]) {
      const sql = (call as Call).sql.replace(/::/g, " ");
      expect(sql).not.toMatch(/[=<>!|~+*/%&^@#-]/);
      expect(sql).toMatch(/^SELECT (session_user pg_catalog\.text|pg_catalog\.current_setting\('search_path'\) pg_catalog\.text|pg_catalog\.set_config\('(statement_timeout|lock_timeout|constraint_exclusion)', \$1 pg_catalog\.text, true\)) ?(AS \w+)?$/);
    }
  });

  test("a session that is not the project's `_app` login gets nothing run on it", async () => {
    for (const other of ["postgres", names.ownerRole, names.anonRole, names.runtimeRole, "mf_admin"]) {
      const { client, calls } = scripted(who(other));
      expect(await restoreSessionDiscipline(client, PROJECT)).toEqual({ ok: false, code: "session_identity_mismatch" });
      expect(calls).toHaveLength(1);
    }
    const { client, calls } = scripted({ rows: [] });
    expect(await restoreSessionDiscipline(client, PROJECT)).toEqual({ ok: false, code: "session_identity_mismatch" });
    expect(calls).toHaveLength(1);
  });

  test("a deferred constraint violation (class 23) at SET CONSTRAINTS is its own code; nothing after it is sent", async () => {
    for (const code of ["23503", "23505", "23514", "23P01"]) {
      const { client, calls } = scripted(who(), ok, ok, ok, sqlError(code));
      expect(await restoreSessionDiscipline(client, PROJECT)).toEqual({ ok: false, code: "deferred_constraint_violation", errorCode: code });
      expect(calls).toHaveLength(5);
    }
    // A failure of SET CONSTRAINTS that is not a constraint violation is a statement failure.
    expect(await restoreSessionDiscipline(scripted(who(), ok, ok, ok, sqlError("P0001")).client, PROJECT)).toEqual({ ok: false, code: "session_statement_failed", errorCode: "P0001" });
    // A class-23 error from any other statement (the first timeout pin, RESET ROLE) is not a deferred-constraint violation.
    for (const answers of [[who(), sqlError("23503")], [who(), ok, ok, ok, ok, sqlError("23503")]] as Answer[][]) {
      expect(await restoreSessionDiscipline(scripted(...answers).client, PROJECT)).toEqual({ ok: false, code: "session_statement_failed", errorCode: "23503" });
    }
  });

  test("a failing statement stops the sequence with a fixed code and the SQLSTATE only", async () => {
    for (let failAt = 0; failAt < 10; failAt++) {
      const script: Answer[] = [who(), ...nine];
      script[failAt] = sqlError("25P02");
      const { client, calls } = scripted(...script);
      const result = await restoreSessionDiscipline(client, PROJECT);
      expect(result).toEqual({ ok: false, code: "session_statement_failed", errorCode: "25P02" });
      expect(calls).toHaveLength(failAt + 1);
      expect(JSON.stringify(result)).not.toContain("secret");
    }
  });

  test("an error code that is not a SQLSTATE or a short Node code is dropped: no text leaves through errorCode", async () => {
    for (const code of ["secret detail that must never surface", "a".repeat(40), "lower", "", "X".repeat(33), "23503\n", " 23503"]) {
      const result = await restoreSessionDiscipline(scripted(who(), sqlError(code)).client, PROJECT);
      expect({ code, result }).toEqual({ code, result: { ok: false, code: "session_statement_failed" } });
    }
    for (const code of ["ECONNRESET", "ERR_SOCKET_CLOSED", "57014", "23P01", "XX000"]) {
      expect(await restoreSessionDiscipline(scripted(who(), ok, sqlError(code)).client, PROJECT)).toEqual({ ok: false, code: "session_statement_failed", errorCode: code });
    }
  });

  test("the verification after the restore decides: an untrusted read-back, a wrong role, a lock that is gone", async () => {
    const withPath = (value: unknown): Answer[] => [who(), ...nine, path(value)];
    expect(await restoreSessionDiscipline(scripted(...withPath("public")).client, PROJECT)).toEqual({ ok: false, code: "session_search_path_untrusted" });
    expect(await restoreSessionDiscipline(scripted(...clean({ current_role_name: names.userRole })).client, PROJECT)).toEqual({ ok: false, code: "session_identity_mismatch" });
    expect(await restoreSessionDiscipline(scripted(...clean({ isolation: "repeatable read" })).client, PROJECT)).toEqual({ ok: false, code: "session_transaction_unsafe" });
    expect(await restoreSessionDiscipline(scripted(...clean({ read_only: "on" })).client, PROJECT)).toEqual({ ok: false, code: "session_transaction_unsafe" });
    expect(await restoreSessionDiscipline(scripted(...clean({ lock_held: false })).client, PROJECT)).toEqual({ ok: false, code: "session_lock_not_held" });
  });

  test("the lock proof requires ExclusiveLock mode (a shared advisory lock on the same key is not the project lock)", async () => {
    const { client, calls } = scripted(...clean());
    await restoreSessionDiscipline(client, PROJECT);
    expect((calls[11] as Call).sql).toContain("AND l.mode::pg_catalog.text = 'ExclusiveLock'");
  });

  test("a project id that is not canonical throws before any query", async () => {
    const { client, calls } = scripted();
    await expect(restoreSessionDiscipline(client, "nope")).rejects.toThrow(InvalidProjectIdError);
    expect(calls).toHaveLength(0);
  });

  test("the source sends fixed statements only: no interpolation, no tenant text, no admin role, no COMMIT or ROLLBACK", () => {
    const source = readFileSync(new URL("./session-discipline.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    // Interpolation appears only in error text for a bad option, never in SQL.
    for (const match of source.matchAll(/\$\{([^}]*)\}/g)) expect(match[1]).toMatch(/^(name|String\(MAX_MIGRATION_TIMEOUT_MS\))$/);
    expect(source).not.toMatch(/new Client|new Pool|manyforge\.apply|\bSET (ROLE|SESSION|LOCAL ROLE)|COMMIT|ROLLBACK|BEGIN/);
    expect(source).not.toMatch(/client\.query[<(]\s*[`"']/);
  });
});
