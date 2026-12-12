import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TRUSTED_SEARCH_PATH, trustedConnectionString } from "./trusted-connection";

const URL_ = "postgres://admin:pw@127.0.0.1:5432/postgres";
const optionsOf = (url: string) => new URL(url).searchParams.get("options");

describe("trustedConnectionString", () => {
  test("adds the trusted search path as a startup option, last", () => {
    expect(optionsOf(trustedConnectionString(URL_))).toBe("-c search_path=pg_catalog,pg_temp");
    expect(TRUSTED_SEARCH_PATH).toBe("pg_catalog, pg_temp");
  });

  test("a search_path or role the URL already names comes first, so ours is the last word and the role is kept", () => {
    const hostile = `${URL_}?options=${encodeURIComponent("-c search_path=public -c role=someone")}`;
    expect(optionsOf(trustedConnectionString(hostile))).toBe("-c search_path=public -c role=someone -c search_path=pg_catalog,pg_temp");
    const withRole = trustedConnectionString(URL_, { role: "mfd_0123_own" });
    expect(optionsOf(withRole)).toBe("-c role=mfd_0123_own -c search_path=pg_catalog,pg_temp");
  });

  test("replaces only the database, keeps credentials and other parameters", () => {
    const out = new URL(trustedConnectionString(`${URL_}?sslmode=disable`, { database: "mfd_x" }));
    expect(out.pathname).toBe("/mfd_x");
    expect(out.username).toBe("admin");
    expect(out.password).toBe("pw");
    expect(out.searchParams.get("sslmode")).toBe("disable");
  });

  test("a role that is not a plain identifier is refused", () => {
    for (const bad of ["", "a b", 'a"b', "a;b", "-c x=y", "x".repeat(64), "role=x"]) {
      expect(() => trustedConnectionString(URL_, { role: bad })).toThrow(RangeError);
    }
  });
});

describe("privileged connections are only made through the trusted helpers", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
  const privileged = [
    ["auth provisioner", read("provisioner.ts")],
    ["data provisioner", readFileSync(join(import.meta.dir, "../../data-service/src/provisioner.ts"), "utf8")],
  ] as const;

  for (const [label, source] of privileged) {
    test(`${label}: no direct client, and every pool is built from a trusted connection string`, () => {
      expect(source).not.toMatch(/new Client\(/);
      const pools = [...source.matchAll(/new Pool\(\{([\s\S]{0,400}?)\}\)/g)];
      expect(pools.length).toBeGreaterThan(0);
      for (const pool of pools) expect(pool[1]).toContain("trustedConnectionString(");
      expect(source).not.toMatch(/\.connect\(\)/); // pool.connect() only inside acquireTrusted
    });

    test(`${label}: catalog lookups are schema-qualified and locks have explicit types`, () => {
      expect(source).not.toMatch(/\b(?:FROM|JOIN)\s+pg_(?:roles|database|namespace|auth_members|db_role_setting|authid|class|proc|policy|default_acl)\b/);
      expect(source).not.toMatch(/(?<![.\w])aclexplode\(/);
      expect(source).not.toMatch(/hashtextextended\(\$1,\s*0\)/);
      for (const match of source.matchAll(/hashtextextended\(([^)]*)\)/g)) expect(match[1]).toContain("::pg_catalog.text");
    });
  }
});
