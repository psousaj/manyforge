import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "./index";

const BASE = {
  MANYFORGE_MODE: "artifact-hosting",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
  MANYFORGE_SECRETS_KEY: "cd".repeat(32),
  MANYFORGE_RUNTIME_JAILER: "off",
  MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: "15.235.63.92",
};
const AUTH = {
  MANYFORGE_AUTH_DATABASE_URL: "postgres://mf_admin:pw-pw-pw-pw@%2Frun%2Fmanyforge-pg/postgres",
  MANYFORGE_AUTH_KEY: "ef".repeat(32),
};

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("MANYFORGE_APP_DATABASE_ADDRESS", () => {
  test("is off when unset or empty", () => {
    expect(loadConfig({ ...BASE, ...AUTH }).appDatabase).toBeUndefined();
    expect(loadConfig({ ...BASE, ...AUTH, MANYFORGE_APP_DATABASE_ADDRESS: "" }).appDatabase).toBeUndefined();
  });

  test("takes the gate's private IPv4 address; the port is fixed", () => {
    const config = loadConfig({ ...BASE, ...AUTH, MANYFORGE_APP_DATABASE_ADDRESS: "10.250.47.2" });
    expect(config.appDatabase).toEqual({ address: "10.250.47.2", port: 5432 });
    for (const ok of ["172.16.0.9", "172.31.255.1", "192.168.1.1"]) {
      expect(loadConfig({ ...BASE, ...AUTH, MANYFORGE_APP_DATABASE_ADDRESS: ok }).appDatabase?.address).toBe(ok);
    }
  });

  test("anything else is refused by name, without echoing the value", () => {
    const messages = new Set<string>();
    for (const bad of ["10.250.47.2:5432", "8.8.8.8", "172.32.0.1", "127.0.0.1", "169.254.169.254", "10.250.47.02", "10.250.47", "10.250.47.256", "gate.internal", "::1", "10.250.47.2 ", "http://10.0.0.1"]) {
      const found = problems({ ...BASE, ...AUTH, MANYFORGE_APP_DATABASE_ADDRESS: bad });
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("MANYFORGE_APP_DATABASE_ADDRESS must be a private IPv4 address literal");
      messages.add(found[0] as string);
    }
    // One fixed message for every bad value: nothing of the value is in it.
    expect(messages.size).toBe(1);
  });

  test("requires ManyForge Auth and artifact-hosting mode", () => {
    expect(problems({ ...BASE, MANYFORGE_APP_DATABASE_ADDRESS: "10.250.47.2" }).join("\n")).toContain("requires ManyForge Auth");
    const { MANYFORGE_SECRETS_KEY: _k, MANYFORGE_RUNTIME_JAILER: _j, MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: _e, ...rest } = BASE;
    const staticMode = { ...rest, MANYFORGE_MODE: "static-artifact-only", ...AUTH, MANYFORGE_APP_DATABASE_ADDRESS: "10.250.47.2" };
    expect(problems(staticMode).join("\n")).toContain("only used with MANYFORGE_MODE=artifact-hosting");
  });

  test("auth stays optional: empty auth variables with an empty address are off, as compose passes them", () => {
    const config = loadConfig({
      ...BASE,
      MANYFORGE_AUTH_DATABASE_URL: "",
      MANYFORGE_AUTH_KEY: "",
      MANYFORGE_APP_DATABASE_ADDRESS: "",
      MANYFORGE_TRUSTED_PROXIES: "",
    });
    expect(config.auth).toBeUndefined();
    expect(config.appDatabase).toBeUndefined();
    expect(config.trustedProxies).toEqual([]);
  });

  test("a unix-socket auth URL is accepted by the full server configuration", () => {
    const config = loadConfig({ ...BASE, ...AUTH });
    expect(config.auth?.databaseUrl).toBe(AUTH.MANYFORGE_AUTH_DATABASE_URL);
  });
});
