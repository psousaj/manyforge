import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DEFAULT_POST_CHECK_MAX_DATABASE_BYTES,
  MAX_POST_CHECK_VIOLATIONS,
  POST_CHECK_SCHEMA_VERSIONS,
  POST_CHECK_VIOLATION_CODES,
  V1_FUNCTION_BODIES,
  platformLayoutV1,
  postCheckSql,
  runPostCheck,
} from "./catalog-post-check";
import { InvalidProjectIdError, deriveDataNames } from "./names";
import type { LockClient } from "./project-lock";
import { DATA_SCHEMA_VERSION } from "./provisioner";
import { platformSetupSql } from "./sql";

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
const rows = (...r: Array<{ code: unknown; object?: unknown }>): Answer => ({ rows: r });
const proved = (answer: Answer) => scripted(path, state(), answer);

describe("the version map", () => {
  test("only v1 exists, and DATA_SCHEMA_VERSION has a post-check (a layout change and its post-check land together)", () => {
    expect(POST_CHECK_SCHEMA_VERSIONS).toEqual([1]);
    expect(POST_CHECK_SCHEMA_VERSIONS).toContain(DATA_SCHEMA_VERSION);
    expect(postCheckSql(1)).toBeString();
    expect(postCheckSql(2)).toBeUndefined();
  });

  test("any other version refuses before a single query: older, newer, fractional, or not a number at all", async () => {
    const bad: unknown[] = [0, 2, 3, -1, 1.5, Number.NaN, Infinity, 2 ** 53, "1", "v1", true, null, undefined, {}, [1], "__proto__", "toString", "constructor", 1n];
    for (const schemaVersion of bad) {
      const { client, calls } = scripted();
      expect({ schemaVersion, result: await runPostCheck(client, PROJECT, { schemaVersion: schemaVersion as number }) }).toEqual({
        schemaVersion,
        result: { ok: false, code: "post_check_version_unsupported" },
      });
      expect(calls).toHaveLength(0);
    }
  });

  test("the options are read once, and a bad quota or project id is a programming error (throws, no query)", async () => {
    for (const maxDatabaseBytes of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 60, "1", null]) {
      const { client, calls } = scripted();
      await expect(runPostCheck(client, PROJECT, { schemaVersion: 1, maxDatabaseBytes: maxDatabaseBytes as number })).rejects.toThrow(RangeError);
      expect(calls).toHaveLength(0);
    }
    await expect(runPostCheck(scripted().client, "prj_x", { schemaVersion: 1 })).rejects.toThrow(InvalidProjectIdError);
    let reads = 0;
    const options = {
      get schemaVersion() {
        reads++;
        return 1;
      },
      get maxDatabaseBytes() {
        reads++;
        return 5;
      },
    };
    await runPostCheck(proved(rows()).client, PROJECT, options);
    expect(reads).toBe(2);
  });
});

describe("runPostCheck", () => {
  test("proves the session first, then sends one statement whose parameters are the names, the quota and the frozen layout", async () => {
    const { client, calls } = proved(rows());
    expect(await runPostCheck(client, PROJECT, { schemaVersion: 1 })).toEqual({ ok: true, schemaVersion: 1 });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.sql).toContain("current_setting('search_path')");
    expect(calls[2]?.sql).toBe(postCheckSql(1) as string);
    expect(calls[2]?.params).toEqual([
      names.appRole,
      names.ownerRole,
      names.anonRole,
      names.userRole,
      names.runtimeRole,
      String(DEFAULT_POST_CHECK_MAX_DATABASE_BYTES),
      [...platformLayoutV1(names)],
    ]);
    expect(DEFAULT_POST_CHECK_MAX_DATABASE_BYTES).toBe(1024 ** 3);
  });

  test("a quota is passed as text (exact for any safe integer)", async () => {
    const { client, calls } = proved(rows());
    await runPostCheck(client, PROJECT, { schemaVersion: 1, maxDatabaseBytes: Number.MAX_SAFE_INTEGER });
    expect(calls[2]?.params[5]).toBe("9007199254740991");
  });

  test("a session that was not proved gets no catalog query, with a fixed code", async () => {
    for (const [answers, expected] of [
      [[{ rows: [{ search_path: "public" }] }], { ok: false, code: "post_check_precondition_failed" }],
      [[path, state({ session_role_name: "postgres" })], { ok: false, code: "post_check_precondition_failed" }],
      [[path, state({ isolation: "serializable" })], { ok: false, code: "post_check_precondition_failed" }],
      [[path, state({ lock_held: false })], { ok: false, code: "post_check_precondition_failed" }],
      [[sqlError("25P02")], { ok: false, code: "post_check_query_failed", errorCode: "25P02" }],
    ] as const) {
      const { client, calls } = scripted(...(answers as unknown as Answer[]));
      expect(await runPostCheck(client, PROJECT, { schemaVersion: 1 })).toEqual(expected);
      expect(calls.length).toBeLessThanOrEqual(2);
    }
  });

  test("violations come back as fixed codes with a bounded, control-character-free object", async () => {
    const long = `public.${"x".repeat(500)}`;
    const result = await runPostCheck(
      proved(rows({ code: "rls_not_forced", object: "public.todos" }, { code: "database_size_exceeded", object: null }, { code: "schema_forbidden", object: "ev\u0000il\n\u001b[31m x\u0085" }, { code: "rule_forbidden", object: long })).client,
      PROJECT,
      { schemaVersion: 1 },
    );
    expect(result).toEqual({
      ok: false,
      code: "post_check_violations",
      truncated: false,
      violations: [
        { code: "rls_not_forced", object: "public.todos" },
        { code: "database_size_exceeded" },
        { code: "schema_forbidden", object: "ev?il??[31m?x?" },
        { code: "rule_forbidden", object: long.slice(0, 200) },
      ],
    });
  });

  test("bidirectional and other format characters, separators and lone surrogates are replaced too, and labels that become equal are reported once", async () => {
    const chars = [0x202e, 0x202a, 0x2066, 0x2069, 0x200e, 0x200b, 0x200d, 0xfeff, 0x00ad, 0x2028, 0x2029, 0x0085, 0x007f, 0xd800].map((c) => String.fromCharCode(c));
    const dirty = `public.a${chars.join("")}b`;
    const result = await runPostCheck(
      proved(rows({ code: "rls_not_enabled", object: dirty }, { code: "rls_not_enabled", object: `public.a${"?".repeat(chars.length)}b` }, { code: "rls_not_enabled", object: "public.ünï-ok" })).client,
      PROJECT,
      { schemaVersion: 1 },
    );
    expect(result).toEqual({
      ok: false,
      code: "post_check_violations",
      truncated: false,
      violations: [
        { code: "rls_not_enabled", object: `public.a${"?".repeat(chars.length)}b` },
        { code: "rls_not_enabled", object: "public.ünï-ok" },
      ],
    });
  });

  test("truncated is decided by the statement's 21 distinct rows, not by what is left after labels are merged", async () => {
    const same = Array.from({ length: 21 }, (_, i) => ({ code: "rls_not_enabled", object: `public.t${String.fromCharCode(0x202e)}${String(i)}`.replace(/\d+$/, "") }));
    const result = await runPostCheck(proved(rows(...same)).client, PROJECT, { schemaVersion: 1 });
    expect(result).toMatchObject({ ok: false, truncated: true });
    expect((result as unknown as { violations: unknown[] }).violations).toHaveLength(1);
  });

  test("at most 20 violations are returned, and truncated says there were more", async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ code: "rls_not_enabled", object: `public.t${String(i)}` }));
    const result = await runPostCheck(proved(rows(...many)).client, PROJECT, { schemaVersion: 1 });
    expect(result).toMatchObject({ ok: false, code: "post_check_violations", truncated: true });
    expect((result as unknown as { violations: unknown[] }).violations).toHaveLength(MAX_POST_CHECK_VIOLATIONS);
    expect((result as unknown as { violations: unknown[] }).violations[19]).toEqual({ code: "rls_not_enabled", object: "public.t19" });
    const exactly = await runPostCheck(proved(rows(...many.slice(0, 20))).client, PROJECT, { schemaVersion: 1 });
    expect(exactly).toMatchObject({ truncated: false });
    expect((exactly as unknown as { violations: unknown[] }).violations).toHaveLength(20);
  });

  test("an answer this build cannot read fails closed: unknown code, absent rows, more rows than the statement can return", async () => {
    for (const answer of [
      rows({ code: "something_new" }),
      rows({ code: null }),
      rows({ code: 7 }),
      rows({ code: "rls_not_forced", object: "ok" }, { code: "__proto__" }),
      { rows: undefined } as unknown as Answer,
      rows(...Array.from({ length: 22 }, () => ({ code: "rls_not_forced" }))),
    ]) {
      expect(await runPostCheck(proved(answer).client, PROJECT, { schemaVersion: 1 })).toEqual({ ok: false, code: "post_check_query_failed" });
    }
  });

  test("a failing statement is a fixed code with the SQLSTATE only", async () => {
    const result = await runPostCheck(proved(sqlError("57014")).client, PROJECT, { schemaVersion: 1 });
    expect(result).toEqual({ ok: false, code: "post_check_query_failed", errorCode: "57014" });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test("every code the statement can emit is a declared code, and every declared code is emitted by it", () => {
    const sql = postCheckSql(1) as string;
    const emitted = new Set([...sql.matchAll(/'([a-z_]+)'(?:::pg_catalog\.text)?\s*(?:AS code|,|\))/g)].map((m) => m[1] as string));
    for (const code of POST_CHECK_VIOLATION_CODES) expect({ code, emitted: sql.includes(`'${code}'`) }).toEqual({ code, emitted: true });
    // and nothing else that looks like a violation code
    const declared = new Set<string>(POST_CHECK_VIOLATION_CODES);
    const looksLikeCode = [...emitted].filter((word) => /_(forbidden|enabled|forced|invoker|present|drift|exceeded)$/.test(word));
    for (const word of looksLikeCode) expect({ word, declared: declared.has(word) }).toEqual({ word, declared: true });
  });
});

describe("the statement is read-only, pinned and qualified", () => {
  const raw = postCheckSql(1) as string;
  // Literals are removed first: privilege and relkind names are data, not statements.
  const stripped = raw.replace(/'(?:[^']|'')*'/g, "''");

  test("it is one SELECT (a WITH ... SELECT) and contains no statement that writes, locks, sets or ends anything", () => {
    expect(raw.trimStart()).toMatch(/^WITH /);
    expect(stripped).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|LOCK|COMMIT|ROLLBACK|SAVEPOINT|SET|RESET|DO|EXECUTE|VACUUM|ANALYZE|REFRESH|DISCARD|LISTEN|NOTIFY|INTO)\b/i);
    expect(stripped).not.toContain(";");
    // A statement whose only side effect could be a write through a function: none of these is referenced.
    expect(stripped).not.toMatch(/\b(set_config|pg_advisory\w*|nextval|setval|lo_\w+|pg_terminate\w*|pg_cancel\w*|dblink\w*)\b/i);
  });

  test("every function is pg_catalog-qualified (the bare words are keywords and column-alias lists)", () => {
    const keywords = new Set(["AS", "ALL", "COALESCE", "IN", "FROM", "SELECT", "NOT", "EXISTS", "AND", "OR", "ANY", "THEN", "WHEN", "ELSE", "ON", "WHERE", "LIMIT"]);
    const aliasLists = new Set(["x", "c", "o", "e", "at", "b", "u", "dom_base", "fn_deps"]);
    const bare = new Set<string>();
    for (const match of stripped.matchAll(/(?<![\w."])(?:(pg_catalog)\.)?([a-z_][a-z0-9_]*)\s*\(/gi)) {
      if (match[1] === undefined) bare.add(match[2] as string);
    }
    for (const word of bare) expect({ word, allowed: keywords.has(word.toUpperCase()) || aliasLists.has(word) }).toEqual({ word, allowed: true });
  });

  test("every catalog relation is pg_catalog-qualified, and only the statement's own CTEs are bare", () => {
    const ctes = new Set(["ns", "rels", "procs", "types", "platform_actual", "dom_base", "fn_deps"]);
    for (const match of stripped.matchAll(/\b(?:FROM|JOIN)\s+([a-z_."]+)/gi)) {
      const relation = match[1] as string;
      if (relation === "ROWS") continue; // `FROM ROWS FROM (pg_catalog.unnest(...), ...)`: a keyword, each function inside is qualified
      expect({ relation, ok: relation.startsWith("pg_catalog.") || ctes.has(relation) }).toEqual({ relation, ok: true });
    }
    expect(stripped.match(/(?<!pg_catalog\.)\bpg_(?!catalog\b)[a-z_]+/g)).toBeNull();
  });

  test("every parameter is explicitly typed, no backslash or dollar quoting, and the order is deterministic", () => {
    expect(stripped.match(/\$\d+(?!::)/g)).toBeNull();
    expect(raw).not.toContain("\\");
    expect(raw).not.toContain("$$");
    expect(raw).toMatch(/ORDER BY d\.code COLLATE pg_catalog\."C", d\.object COLLATE pg_catalog\."C"\s+LIMIT 21$/);
    // Every branch is cut at 21 rows before the union.
    expect(raw.match(/ LIMIT 21\)/g)?.length).toBeGreaterThanOrEqual(25);
  });

  test("every check is made distinct and ordered before it is cut, and the union again (so the cut and truncated are deterministic)", () => {
    const branches = raw.match(/\(SELECT x\.code AS code, x\.object AS object\n\s+FROM \(SELECT DISTINCT b\.code AS code, pg_catalog\.left\(b\.object, 400\) AS object\n\s+FROM \(/g) ?? [];
    expect(branches.length).toBeGreaterThanOrEqual(26);
    expect(raw.match(/ORDER BY x\.code COLLATE pg_catalog\."C", x\.object COLLATE pg_catalog\."C"\n\s+LIMIT 21\)/g)?.length).toBe(branches.length);
    // No LIMIT anywhere that is not preceded by an ORDER BY in the C collation.
    for (const limit of raw.matchAll(/LIMIT 21/g)) {
      expect(raw.slice(Math.max(0, (limit.index ?? 0) - 90), limit.index)).toMatch(/COLLATE pg_catalog\."C"\s*$/);
    }
  });

  test("the _RETURN exemption requires the SELECT event type, and the two new checks are in the statement", () => {
    expect(raw).toContain("w.rulename::pg_catalog.text = '_RETURN' AND w.ev_type::pg_catalog.text = '1'");
    expect(raw).toContain("g.tgdeferrable AND NOT g.tgisinternal");
    expect(raw).toContain("s.setconfig @> ARRAY['search_path=public']");
  });

  test("the deferral, cast, role-change and grant-option checks are in the statement", () => {
    expect(raw).toContain("k.condeferrable AND k.contype::pg_catalog.text <> 't'");
    expect(raw).toContain("g.tgdeferrable AND NOT g.tgisinternal");
    expect(raw).toContain("n.nspname::pg_catalog.text <> 'pg_catalog'");
    expect(raw).toContain("JOIN pg_catalog.pg_proc p ON p.oid = c.castfunc");
    // The role-change detector: this backend, granted, above AccessShareLock, on exactly the three shared role catalogs.
    expect(raw).toContain("l.pid = pg_catalog.pg_backend_pid() AND l.granted");
    expect(raw).toContain("l.mode::pg_catalog.text <> 'AccessShareLock'");
    for (const catalog of ["pg_authid", "pg_db_role_setting", "pg_auth_members"]) expect(raw).toContain(`to_regclass('pg_catalog.${catalog}'::pg_catalog.text)`);
    // ACL descriptions carry the grant option (`+`), so a grant option on a platform ACL entry is drift.
    expect(raw).toContain("a.privilege_type::pg_catalog.text || CASE WHEN a.is_grantable THEN '+' ELSE '' END");
  });

  test("the foreign-key coercion rule compares all three operators with the base types (domains resolved) and treats a missing operator as a violation", () => {
    expect(raw).toContain("k.contype::pg_catalog.text = 'f'");
    for (const operator of ["o_pf", "o_pp", "o_ff"]) expect(raw).toContain(`LEFT JOIN pg_catalog.pg_operator ${operator} ON ${operator}.oid =`);
    expect(raw).toContain("ROWS FROM (pg_catalog.unnest(k.conkey), pg_catalog.unnest(k.confkey), pg_catalog.unnest(k.conpfeqop)");
    expect(raw).toContain("WHERE NOT COALESCE(");
    expect(raw).toMatch(/\),\s+false\)\)/);
    expect(raw).toContain("WITH RECURSIVE ns AS");
  });

  test("the stored-expression rule follows pg_depend to functions outside pg_catalog and the platform schemas, for each object kind", () => {
    expect(raw).toContain("d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass");
    expect(raw).toContain("d.refclassid = 'pg_catalog.pg_operator'::pg_catalog.regclass");
    expect(raw).toContain("n.nspname::pg_catalog.text <> ALL (ARRAY['pg_catalog', 'auth', 'manyforge']::pg_catalog.text[])");
    for (const catalog of ["pg_attrdef", "pg_constraint", "pg_class", "pg_statistic_ext"]) expect(raw).toContain(`f.classid = 'pg_catalog.${catalog}'::pg_catalog.regclass`);
    for (const kind of ["'generated column '", "'default '", "'check '", "'index '", "'partition key '", "'statistics '"]) expect(raw).toContain(kind);
  });

  test("the source passes values only as parameters", () => {
    const source = readFileSync(new URL("./catalog-post-check.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(source).not.toMatch(/client\.query[<(]\s*[`"']/);
    expect(source).not.toMatch(/new Client|new Pool|manyforge\.apply/);
  });
});

describe("the frozen v1 layout", () => {
  test("function bodies and the platform schema names agree with the text the provisioner actually runs", () => {
    const setup = platformSetupSql(names).join("\n");
    for (const body of Object.values(V1_FUNCTION_BODIES)) expect(setup).toContain(`$fn$ ${body} $fn$`);
    expect(setup).toContain('CREATE OR REPLACE FUNCTION "auth".uid() RETURNS text LANGUAGE sql STABLE SECURITY INVOKER');
    expect(setup).toContain('CREATE OR REPLACE FUNCTION "auth".role() RETURNS text LANGUAGE sql STABLE SECURITY INVOKER');
    expect(setup).toContain('CREATE OR REPLACE FUNCTION "manyforge".apply(sql text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER');
    expect(setup).toContain('GRANT SELECT, INSERT ON TABLE "manyforge".migrations TO');
    expect(setup).toContain('GRANT USAGE, CREATE ON SCHEMA "public" TO');
    expect(setup).toContain("seq bigint GENERATED ALWAYS AS IDENTITY");
    expect(setup).toContain("id text PRIMARY KEY");
  });

  test("describes every platform object once, with the project's own role names and nothing derived at run time", () => {
    const layout = platformLayoutV1(names);
    expect(new Set(layout).size).toBe(layout.length);
    expect(layout).toHaveLength(16);
    expect(Object.isFrozen(layout)).toBe(true);
    // The SQL sorts an ACL by grantee, then privilege (C order): anon, app, user.
    expect(layout).toContain(`schema public|owner=pg_database_owner acl=${names.anonRole}:USAGE,${names.appRole}:CREATE,${names.appRole}:USAGE,${names.userRole}:USAGE`);
    expect(layout).toContain(`relation manyforge.migrations|kind=r owner=${names.ownerRole} rls=true/true acl=${names.appRole}:INSERT,${names.appRole}:SELECT`);
    expect(layout).toContain(`policy manyforge.migrations migrations_app_insert|cmd=a permissive=true roles=${names.appRole} using=- check=true`);
    expect(layout.some((line) => line.startsWith("function auth.uid()|") && line.includes("secdef=false") && line.includes("config=-"))).toBe(true);
    // Nothing in it names another project.
    const other = deriveDataNames("prj_00000002-0000-4000-8000-000000000000");
    expect(layout.join("\n")).not.toContain(other.hex);
    expect(platformLayoutV1(other).join("\n")).not.toContain(names.hex);
  });
});
