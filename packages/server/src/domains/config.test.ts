import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../index";
import { reservedHostnames } from "./config";

const GOOD_ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
};
const TOKEN = "Zk3_9aQe-Lm0pXyWvUtSrQpOnMlKjIhGfEdCbA12";
const ZONE = "0123456789abcdef0123456789abcdef";
const CF_ENV = {
  ...GOOD_ENV,
  MANYFORGE_DOMAIN_PROVIDER: "cloudflare",
  MANYFORGE_CF_API_TOKEN: TOKEN,
  MANYFORGE_CF_ZONE_ID: ZONE,
  MANYFORGE_DOMAIN_CNAME_TARGET: "sites.forge-sites.example",
};
const TLS_ENV = {
  MANYFORGE_TLS_ASK_PORT: "8081",
  MANYFORGE_TLS_ACME_EMAIL: "ops@forge.example",
  MANYFORGE_LISTEN_ADDRESS: "127.0.0.1",
};

function problemsOf(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("domain settings", () => {
  test("unset: the feature is off", () => {
    expect(loadConfig(GOOD_ENV).domains).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_DOMAIN_PROVIDER: "" }).domains).toBeUndefined();
  });

  test("cloudflare: provider, zone, CNAME target and token", () => {
    const { domains } = loadConfig(CF_ENV);
    expect(domains).toMatchObject({ provider: "cloudflare", cnameTarget: "sites.forge-sites.example", cloudflare: { zoneId: ZONE } });
    expect(domains?.cloudflare?.apiToken).toBe(TOKEN);
    expect(domains?.cloudflare?.zoneName).toBeUndefined();
  });

  test("the optional zone name must be an ancestor of the CNAME target", () => {
    expect(loadConfig({ ...CF_ENV, MANYFORGE_CF_ZONE_NAME: "FORGE-sites.example" }).domains?.cloudflare?.zoneName).toBe("forge-sites.example");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_ZONE_NAME: "other.example" })).toContain(
      "MANYFORGE_CF_ZONE_NAME must be the CNAME target's zone: an ancestor of MANYFORGE_DOMAIN_CNAME_TARGET",
    );
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_ZONE_NAME: "bad name" })[0]).toContain("MANYFORGE_CF_ZONE_NAME must be a host name");
  });

  test("the CNAME target is the site base domain or a name under it, and never the management host", () => {
    expect(loadConfig({ ...CF_ENV, MANYFORGE_DOMAIN_CNAME_TARGET: "forge-sites.example" }).domains?.cnameTarget).toBe("forge-sites.example");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_DOMAIN_CNAME_TARGET: "elsewhere.example" })).toContain(
      "MANYFORGE_DOMAIN_CNAME_TARGET must be the site base domain or a name under it",
    );
    expect(problemsOf({ ...CF_ENV, MANYFORGE_DOMAIN_CNAME_TARGET: "sites.forge-sites.example." })[0]).toContain("must be a host name without scheme");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_DOMAIN_CNAME_TARGET: "https://sites.forge-sites.example" })[0]).toContain("must be a host name without scheme");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_DOMAIN_CNAME_TARGET: "" })).toContain("MANYFORGE_DOMAIN_CNAME_TARGET is required when MANYFORGE_DOMAIN_PROVIDER is set");
  });

  test("every Cloudflare variable is required with the provider, and malformed values are refused by name", () => {
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_API_TOKEN: undefined })).toContain("MANYFORGE_CF_API_TOKEN is required when MANYFORGE_DOMAIN_PROVIDER=cloudflare");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_ZONE_ID: undefined })).toContain("MANYFORGE_CF_ZONE_ID is required when MANYFORGE_DOMAIN_PROVIDER=cloudflare");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_ZONE_ID: "ABCDEF" })).toContain("MANYFORGE_CF_ZONE_ID must be 32 lowercase hexadecimal characters");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_ZONE_ID: ZONE.toUpperCase() })).toContain("MANYFORGE_CF_ZONE_ID must be 32 lowercase hexadecimal characters");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_API_TOKEN: "short" }).join("\n")).toContain("MANYFORGE_CF_API_TOKEN is not a valid Cloudflare API token");
    expect(problemsOf({ ...CF_ENV, MANYFORGE_CF_API_TOKEN: `${TOKEN} x` }).join("\n")).toContain("MANYFORGE_CF_API_TOKEN is not a valid Cloudflare API token");
  });

  test("an unknown provider is refused", () => {
    expect(problemsOf({ ...CF_ENV, MANYFORGE_DOMAIN_PROVIDER: "route53" })).toContain("MANYFORGE_DOMAIN_PROVIDER must be one of: cloudflare, caddy");
  });

  test("settings without a provider are refused rather than silently ignored", () => {
    for (const name of ["MANYFORGE_CF_API_TOKEN", "MANYFORGE_CF_ZONE_ID", "MANYFORGE_DOMAIN_CNAME_TARGET", "MANYFORGE_CF_ZONE_NAME"] as const) {
      expect(problemsOf({ ...GOOD_ENV, [name]: "x" })).toContain(`${name} requires MANYFORGE_DOMAIN_PROVIDER`);
    }
  });

  test("caddy: needs TLS and the CNAME target, and takes no Cloudflare settings", () => {
    const caddy = { ...GOOD_ENV, ...TLS_ENV, MANYFORGE_DOMAIN_PROVIDER: "caddy", MANYFORGE_DOMAIN_CNAME_TARGET: "sites.forge-sites.example" };
    const config = loadConfig(caddy);
    expect(config.domains).toEqual({ provider: "caddy", cnameTarget: "sites.forge-sites.example" });
    expect(config.domains?.cloudflare).toBeUndefined();
    expect(problemsOf({ ...GOOD_ENV, MANYFORGE_DOMAIN_PROVIDER: "caddy", MANYFORGE_DOMAIN_CNAME_TARGET: "sites.forge-sites.example" }).join("\n")).toContain("requires the MANYFORGE_TLS_* settings");
    expect(problemsOf({ ...caddy, MANYFORGE_CF_ZONE_ID: ZONE })).toContain('MANYFORGE_CF_ZONE_ID must not be set when MANYFORGE_DOMAIN_PROVIDER is "caddy"');
  });

  test("works in the flat layout, where the CNAME target sits under the one base domain", () => {
    const env = {
      MANYFORGE_MODE: "static-artifact-only",
      MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
      MANYFORGE_HOST_LAYOUT: "flat",
      MANYFORGE_BASE_DOMAIN: "forge-flat.example",
      MANYFORGE_MANAGEMENT_HOST: "forge.forge-flat.example",
      MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
      MANYFORGE_LISTEN_PORT: "8080",
      MANYFORGE_DOMAIN_PROVIDER: "cloudflare",
      MANYFORGE_CF_API_TOKEN: TOKEN,
      MANYFORGE_CF_ZONE_ID: ZONE,
      MANYFORGE_DOMAIN_CNAME_TARGET: "sites.forge-flat.example",
    };
    expect(loadConfig(env).domains?.cnameTarget).toBe("sites.forge-flat.example");
  });
});

describe("the Cloudflare API token never leaks from the configuration", () => {
  test("not through JSON, Object.keys, spreading or inspect, and no problem message repeats a value", () => {
    const config = loadConfig({ ...CF_ENV, MANYFORGE_CF_ZONE_NAME: "forge-sites.example" });
    for (const text of [
      JSON.stringify(config),
      Object.keys(config.domains?.cloudflare ?? {}).join(","),
      JSON.stringify({ ...config.domains?.cloudflare }),
      Bun.inspect(config),
      Bun.inspect(config.domains),
      String(config.domains?.cloudflare),
    ]) {
      expect(text).not.toContain(TOKEN);
    }
    const bad = problemsOf({ ...CF_ENV, MANYFORGE_CF_API_TOKEN: "not a token \u0001 SUPERSECRETVALUE", MANYFORGE_CF_ZONE_ID: "SUPERSECRETZONE", MANYFORGE_DOMAIN_CNAME_TARGET: "SUPERSECRET target" }).join("\n");
    expect(bad).not.toContain("SUPERSECRET");
  });
});

describe("reservedHostnames", () => {
  test("lists the platform's own names, deduplicated and lowercase, plus the zone name when known", () => {
    const config = loadConfig({ ...CF_ENV, MANYFORGE_CF_ZONE_NAME: "forge-sites.example" });
    expect(reservedHostnames({ ...config, domains: config.domains! }).sort()).toEqual(
      ["forge-previews.example", "forge-sites.example", "manage.forge.example", "sites.forge-sites.example"].sort(),
    );
    const withoutZone = loadConfig(CF_ENV);
    expect(reservedHostnames({ ...withoutZone, domains: withoutZone.domains! })).not.toContain("forge-sites.example.zone");
  });
});
