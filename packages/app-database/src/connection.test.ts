import { describe, expect, test } from "bun:test";
import { APP_DATABASE_PORT, appDatabaseSecrets, appDatabaseUrl, loginWorks } from "./connection";

const names = { database: "mfp_0123abcd456748908bcdef0123456789", role: "mfp_0123abcd456748908bcdef0123456789" };

describe("appDatabaseUrl", () => {
  test("is postgres://<role>:<password>@<gate ip>:5432/<database>?sslmode=disable, with the IP literal", () => {
    const url = appDatabaseUrl({ address: "10.250.47.2", names, password: "AbC-_123" });
    expect(url).toBe(`postgres://${names.role}:AbC-_123@10.250.47.2:5432/${names.database}?sslmode=disable`);
    expect(APP_DATABASE_PORT).toBe(5432);
    const parsed = new URL(url);
    expect([parsed.protocol, parsed.hostname, parsed.port, parsed.username, parsed.password, parsed.pathname, parsed.search]).toEqual([
      "postgres:",
      "10.250.47.2",
      "5432",
      names.role,
      "AbC-_123",
      `/${names.database}`,
      "?sslmode=disable",
    ]);
  });

  test("a password with URL syntax in it is encoded, never able to change the host", () => {
    const url = appDatabaseUrl({ address: "10.250.47.2", names, password: "p@ss/word:#?x" });
    const parsed = new URL(url);
    expect(parsed.hostname).toBe("10.250.47.2");
    expect(decodeURIComponent(parsed.password)).toBe("p@ss/word:#?x");
  });

  test("only an IPv4 literal host and a valid port are accepted (no DNS name, so nothing to resolve or hijack)", () => {
    for (const address of ["gate.internal", "10.250.47", "10.250.47.2:5432", "::1", "10.250.47.256x", "", " 10.250.47.2", "010.250.47.2"]) {
      expect(() => appDatabaseUrl({ address, names, password: "x" })).toThrow(RangeError);
    }
    for (const port of [0, 70000, 1.5, -1]) {
      expect(() => appDatabaseUrl({ address: "10.250.47.2", port, names, password: "x" })).toThrow(RangeError);
    }
    expect(appDatabaseUrl({ address: "127.0.0.1", port: 55432, names, password: "x" })).toContain("@127.0.0.1:55432/");
  });
});

describe("appDatabaseSecrets", () => {
  test("names both what a log must never show: the whole URL and the bare password", () => {
    const url = appDatabaseUrl({ address: "10.250.47.2", names, password: "pw-pw-pw-pw-pw-pw" });
    expect(appDatabaseSecrets(url, "pw-pw-pw-pw-pw-pw")).toEqual([url, "pw-pw-pw-pw-pw-pw"]);
  });
});

describe("loginWorks", () => {
  test("is false, quickly and without an error, when nothing answers", async () => {
    const started = Date.now();
    expect(await loginWorks("postgres://u:p@127.0.0.1:1/db?sslmode=disable")).toBe(false);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});
