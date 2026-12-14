import { describe, expect, test } from "bun:test";
import { Client } from "pg";
import { AuthConfigError, loadAuthConfig, socketDirectoryOf } from "./config";

const URL_OK = "postgres://mf_admin:s3cr3t-pw@db.internal:5432/postgres?sslmode=verify-full";
const KEY_OK = "ab".repeat(32);

function problems(env: Record<string, string>): readonly string[] {
  try {
    loadAuthConfig(env);
  } catch (error) {
    if (error instanceof AuthConfigError) return error.problems;
    throw error;
  }
  throw new Error("expected AuthConfigError");
}

describe("loadAuthConfig", () => {
  test("auth stays off when no auth variable is set", () => {
    expect(loadAuthConfig({})).toBeUndefined();
    expect(loadAuthConfig({ MANYFORGE_MODE: "static-artifact-only", UNRELATED: "x" })).toBeUndefined();
  });

  test("accepts a complete valid configuration", () => {
    const config = loadAuthConfig({
      MANYFORGE_AUTH_DATABASE_URL: URL_OK,
      MANYFORGE_AUTH_KEY: KEY_OK,
      MANYFORGE_TRUSTED_PROXIES: "10.0.0.1, ::1,10.0.0.1",
    });
    expect(config?.databaseUrl).toBe(URL_OK);
    expect(config?.authKey).toEqual(new Uint8Array(Buffer.from(KEY_OK, "hex")));
    expect(config?.trustedProxies).toEqual(["10.0.0.1", "::1"]);
  });

  test("trusted proxies are optional and default to none", () => {
    const config = loadAuthConfig({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: KEY_OK });
    expect(config?.trustedProxies).toEqual([]);
  });

  test("is all-or-nothing: either variable alone is an error", () => {
    expect(problems({ MANYFORGE_AUTH_DATABASE_URL: URL_OK })).toEqual(["MANYFORGE_AUTH_KEY is required"]);
    expect(problems({ MANYFORGE_AUTH_KEY: KEY_OK })).toEqual(["MANYFORGE_AUTH_DATABASE_URL is required"]);
  });

  test("rejects a short, non-hex or odd-length key", () => {
    for (const key of ["ab".repeat(31), "zz".repeat(32), `${KEY_OK}a`, ""]) {
      expect(problems({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: key })).toHaveLength(1);
    }
  });

  test("rejects unusable database URLs", () => {
    for (const url of [
      "mysql://u:p@h/db",
      "postgres://h/db",
      "postgres://u@h/db",
      "postgres://u:p@h",
      "postgres://u:p@h/db?application_name=x",
      "postgres://u:p@h/db?sslmode=allow",
      "not a url",
    ]) {
      expect(problems({ MANYFORGE_AUTH_DATABASE_URL: url, MANYFORGE_AUTH_KEY: KEY_OK })).toHaveLength(1);
    }
    expect(loadAuthConfig({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: KEY_OK })).toBeDefined();
  });

  test("rejects duplicate sslmode parameters", () => {
    const duplicate = "postgres://u:p@127.0.0.1/postgres?sslmode=disable&sslmode=require";
    // The effective pg-connection-string parser collapses repeated keys; this can silently change TLS behavior.
    const effective = new Client({ connectionString: duplicate }) as Client & { readonly connectionParameters: { readonly ssl: unknown } };
    expect(effective.connectionParameters.ssl).toEqual({});
    expect(problems({
      MANYFORGE_AUTH_DATABASE_URL: duplicate,
      MANYFORGE_AUTH_KEY: KEY_OK,
    })).toHaveLength(1);
  });

  test("a non-loopback host requires sslmode=verify-full; loopback does not", () => {
    const withUrl = (url: string) => ({ MANYFORGE_AUTH_DATABASE_URL: url, MANYFORGE_AUTH_KEY: KEY_OK });
    for (const url of [
      "postgres://u:p@db.internal/postgres",
      "postgres://u:p@db.internal/postgres?sslmode=require",
      "postgres://u:p@db.internal/postgres?sslmode=verify-ca",
      "postgres://u:p@db.internal/postgres?sslmode=disable",
      "postgres://u:p@10.0.0.5/postgres",
      "postgres://u:p@localhost.evil.example/postgres",
      "postgres://u:p@128.0.0.1/postgres",
    ]) {
      expect(problems(withUrl(url))).toHaveLength(1);
    }
    for (const url of [
      "postgres://u:p@localhost/postgres",
      "postgres://u:p@127.0.0.1:5432/postgres",
      "postgres://u:p@127.9.9.9/postgres",
      "postgres://u:p@[::1]:5432/postgres",
      "postgres://u:p@db.internal/postgres?sslmode=verify-full",
    ]) {
      expect(loadAuthConfig(withUrl(url))).toBeDefined();
    }
  });

  test("a malformed percent-encoded database name is a config problem, not a thrown URIError", () => {
    expect(problems({ MANYFORGE_AUTH_DATABASE_URL: "postgres://u:p@127.0.0.1/%E0%A4%A", MANYFORGE_AUTH_KEY: KEY_OK })).toHaveLength(1);
  });

  test("rejects malformed trusted proxies, even when auth is otherwise off", () => {
    for (const value of ["10.0.0.0/8", "proxy.example.com", "1.2.3.4,", "999.1.1.1"]) {
      expect(problems({ MANYFORGE_TRUSTED_PROXIES: value })).toHaveLength(1);
    }
  });

  test("empty means unset, for each of the three variables", () => {
    // What a compose file hands over for variables an operator left blank.
    expect(loadAuthConfig({ MANYFORGE_AUTH_DATABASE_URL: "", MANYFORGE_AUTH_KEY: "", MANYFORGE_TRUSTED_PROXIES: "" })).toBeUndefined();
    // Proxies are independent of auth being on.
    expect(loadAuthConfig({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: KEY_OK, MANYFORGE_TRUSTED_PROXIES: "" })?.trustedProxies).toEqual([]);
    // A half-configured pair is still an error: an empty URL beside a real key is a missing password, not "off".
    expect(problems({ MANYFORGE_AUTH_DATABASE_URL: "", MANYFORGE_AUTH_KEY: KEY_OK })).toEqual(["MANYFORGE_AUTH_DATABASE_URL is required"]);
    expect(problems({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: "" })).toEqual(["MANYFORGE_AUTH_KEY is required"]);
  });

  test("a percent-encoded socket directory host is local: no TLS needed, sslmode only absent or disable", () => {
    const withUrl = (url: string) => ({ MANYFORGE_AUTH_DATABASE_URL: url, MANYFORGE_AUTH_KEY: KEY_OK });
    for (const url of [
      "postgres://mf_admin:pw@%2Frun%2Fmanyforge-pg/postgres",
      "postgres://mf_admin:pw@%2Frun%2Fmanyforge-pg/postgres?sslmode=disable",
      "postgres://mf_admin:pw@%2fvar%2frun%2fpostgresql:5432/postgres",
    ]) {
      expect(loadAuthConfig(withUrl(url))?.databaseUrl).toBe(url);
    }
    for (const url of [
      "postgres://mf_admin:pw@%2Frun%2Fmanyforge-pg/postgres?sslmode=require",
      "postgres://mf_admin:pw@%2Frun%2Fmanyforge-pg/postgres?sslmode=verify-full",
      "postgres://mf_admin:pw@%2Frun%2Fmanyforge-pg/postgres?sslmode=prefer",
    ]) {
      expect(problems(withUrl(url))).toHaveLength(1);
    }
  });

  test("socketDirectoryOf accepts only a plain normalized absolute directory written in encoded form", () => {
    expect(socketDirectoryOf("%2Frun%2Fmanyforge-pg")).toBe("/run/manyforge-pg");
    expect(socketDirectoryOf("%2Ftmp%2Fa.b_c-d")).toBe("/tmp/a.b_c-d");
    for (const host of [
      "db.internal",
      "127.0.0.1",
      "/run/manyforge-pg", // a raw path is not a URL host
      "run%2Fmanyforge-pg", // not absolute
      "%2Frun%2F..%2Fetc", // dot-dot
      "%2Frun%2F%2Fpg", // empty segment
      "%2Frun%2Fpg%2F", // trailing slash
      "%2F", // the root itself
      "%2Frun%2Fpg%00x", // NUL
      "%2Frun%2Fa%20b", // a space
      "%2Frun%2Fpg%5C", // a backslash
      "%2Frun%2F%E0%A4%A", // malformed encoding
    ]) {
      expect(socketDirectoryOf(host)).toBeUndefined();
    }
  });

  test("a hostile host that merely contains an encoded slash is not treated as a socket", () => {
    const withUrl = (url: string) => ({ MANYFORGE_AUTH_DATABASE_URL: url, MANYFORGE_AUTH_KEY: KEY_OK });
    // A DNS-looking name with an encoded path in it must still satisfy the TLS rule for remote hosts.
    expect(problems(withUrl("postgres://u:p@evil.example%2Frun%2Fpg/postgres"))).toHaveLength(1);
  });

  test("rejects unknown MANYFORGE_AUTH_* names", () => {
    expect(problems({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: KEY_OK, MANYFORGE_AUTH_KEYY: "x" })).toEqual([
      "MANYFORGE_AUTH_KEYY is not a known setting",
    ]);
  });

  test("never echoes values in errors", () => {
    const secretUrl = "postgres://admin:hunter2-very-secret@h/db?evil=1";
    const secretKey = "g".repeat(64);
    let message = "";
    try {
      loadAuthConfig({ MANYFORGE_AUTH_DATABASE_URL: secretUrl, MANYFORGE_AUTH_KEY: secretKey, MANYFORGE_TRUSTED_PROXIES: "secret-host" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    for (const leaked of ["hunter2", "admin", secretKey, "secret-host"]) expect(message).not.toContain(leaked);
  });

  test("the loaded config does not serialize its secrets", () => {
    const config = loadAuthConfig({ MANYFORGE_AUTH_DATABASE_URL: URL_OK, MANYFORGE_AUTH_KEY: KEY_OK });
    const text = JSON.stringify(config);
    expect(text).not.toContain("s3cr3t");
    expect(text).not.toContain(KEY_OK);
    expect(Object.isFrozen(config)).toBe(true);
  });
});
