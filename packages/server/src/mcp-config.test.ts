import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig, loadProcessConfig } from "./index";
import {
  hashOperatorPassword,
  isAcceptableOperatorPasswordHash,
  OPERATOR_PASSWORD_MAX_LENGTH,
  OPERATOR_PASSWORD_MIN_LENGTH,
} from "./operator-password";

const GOOD_ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
};
const SALT = "c29tZXNhbHRzb21lc2FsdA";
const HASH = "aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";
const phc = (params: string, version = "v=19") => `$argon2id$${version}$${params}$${SALT}$${HASH}`;
const VALID = phc("m=19456,t=2,p=1");
const PLAIN = "a plain operator pass";

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("isAcceptableOperatorPasswordHash", () => {
  test.each([
    ["the minimum cost", phc("m=19456,t=2,p=1"), true],
    ["a higher cost", phc("m=65536,t=3,p=4"), true],
    ["memory below the minimum", phc("m=19455,t=2,p=1"), false],
    ["too few iterations", phc("m=19456,t=1,p=1"), false],
    ["zero lanes", phc("m=19456,t=2,p=0"), false],
    ["absurd memory", phc("m=999999999,t=2,p=1"), false],
    ["argon2i", `$argon2i$v=19$m=65536,t=3,p=1$${SALT}$${HASH}`, false],
    ["argon2d", `$argon2d$v=19$m=65536,t=3,p=1$${SALT}$${HASH}`, false],
    ["an old version", phc("m=65536,t=3,p=1", "v=16"), false],
    ["a missing version", `$argon2id$m=65536,t=3,p=1$${SALT}$${HASH}`, false],
    ["parameters in another order", phc("t=2,m=19456,p=1"), false],
    ["bcrypt", "$2b$12$abcdefghijklmnopqrstuuMHuGXe.LDBWy1.NwcYnJH.kWz8bhTXi", false],
    ["a plaintext password", "correct horse battery staple", false],
    ["an empty string", "", false],
    ["a short salt", `$argon2id$v=19$m=19456,t=2,p=1$abc$${HASH}`, false],
    ["a trailing newline", `${VALID}\n`, false],
    ["leading whitespace", ` ${VALID}`, false],
    ["more than 512 characters", `$argon2id$v=19$m=19456,t=2,p=1$${SALT}$${"A".repeat(600)}`, false],
  ])("%s", (_name, value, expected) => {
    expect(isAcceptableOperatorPasswordHash(value)).toBe(expected);
  });

  test("accepts what hashOperatorPassword makes, and Bun's own default argon2id output", async () => {
    const hash = await hashOperatorPassword("a-long-enough-password");
    expect(isAcceptableOperatorPasswordHash(hash)).toBe(true);
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(await Bun.password.verify("a-long-enough-password", hash)).toBe(true);
    expect(await Bun.password.verify("another-long-password", hash)).toBe(false);
    expect(isAcceptableOperatorPasswordHash(await Bun.password.hash("x".repeat(12), { algorithm: "argon2id" }))).toBe(true);
  });

  test("hashOperatorPassword refuses passwords that are too short or too long", async () => {
    await expect(hashOperatorPassword("x".repeat(OPERATOR_PASSWORD_MIN_LENGTH - 1))).rejects.toThrow(RangeError);
    await expect(hashOperatorPassword("x".repeat(257))).rejects.toThrow(RangeError);
  });
});

describe("loadConfig: remote MCP", () => {
  test("is off by default: no mcp, and trusted proxies default to none", () => {
    const config = loadConfig(GOOD_ENV);
    expect(config.mcp).toBeUndefined();
    expect(config.trustedProxies).toEqual([]);
  });

  test("a valid hash turns it on; the hash is not enumerable so logging the config cannot leak it", () => {
    const config = loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD_HASH: VALID });
    expect(config.mcp?.operatorPasswordHash).toBe(VALID);
    expect(config.mcp?.allowedOrigins).toEqual([]);
    expect(JSON.stringify(config)).not.toContain("argon2");
  });

  test.each([
    ["a weak memory cost", phc("m=1024,t=2,p=1")],
    ["a weak iteration count", phc("m=19456,t=1,p=1")],
    ["argon2i", `$argon2i$v=19$m=65536,t=3,p=1$${SALT}$${HASH}`],
    ["bcrypt", "$2b$12$abcdefghijklmnopqrstuuMHuGXe.LDBWy1.NwcYnJH.kWz8bhTXi"],
    ["a plaintext password", "hunter2-hunter2-hunter2"],
  ])("rejects %s, naming the variable and never echoing the value", (_name, value) => {
    const found = problems({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD_HASH: value });
    expect(found.join("\n")).toContain("MANYFORGE_OPERATOR_PASSWORD_HASH");
    expect(found.join("\n")).not.toContain(value);
  });

  test("empty values mean unset (Coolify passes blanks): remote MCP and the dashboard are off and the config loads", () => {
    for (const blank of [
      { MANYFORGE_OPERATOR_PASSWORD_HASH: "" },
      { MANYFORGE_OPERATOR_PASSWORD: "" },
      { MANYFORGE_OPERATOR_PASSWORD: "", MANYFORGE_OPERATOR_PASSWORD_HASH: "" },
      { MANYFORGE_OPERATOR_PASSWORD: "", MANYFORGE_OPERATOR_PASSWORD_HASH: "", MANYFORGE_MCP_ALLOWED_ORIGINS: "", MANYFORGE_MCP_ALLOW_STATIC_TOKENS: "" },
    ]) {
      expect(loadConfig({ ...GOOD_ENV, ...blank }).mcp).toBeUndefined();
    }
  });

  test("a blank password with a real hash (or the reverse) is not 'both set'", () => {
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: "", MANYFORGE_OPERATOR_PASSWORD_HASH: VALID }).mcp?.operatorPasswordHash).toBe(VALID);
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN, MANYFORGE_OPERATOR_PASSWORD_HASH: "" }).mcp).toBeDefined();
  });

  test("MANYFORGE_OPERATOR_PASSWORD is hashed at startup (argon2id m=65536,t=3) and the plaintext is not kept in the config", async () => {
    const config = loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN });
    const hash = config.mcp?.operatorPasswordHash;
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(isAcceptableOperatorPasswordHash(hash ?? "")).toBe(true);
    expect(await Bun.password.verify(PLAIN, hash ?? "")).toBe(true);
    expect(await Bun.password.verify(`${PLAIN}x`, hash ?? "")).toBe(false);
    const dump = [JSON.stringify(config), Bun.inspect(config), Object.getOwnPropertyNames(config.mcp ?? {}).join(","), JSON.stringify(config.mcp)].join("\n");
    expect(dump).not.toContain(PLAIN);
    expect(JSON.stringify(config)).not.toContain("argon2"); // the hash is non-enumerable, as before
    expect(Object.values(config.mcp ?? {}).join("|")).not.toContain(PLAIN);
  });

  test("the same password hashes to a different salted hash each start", () => {
    const a = loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN }).mcp?.operatorPasswordHash;
    const b = loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN }).mcp?.operatorPasswordHash;
    expect(a).not.toBe(b);
  });

  test.each([
    ["too short", "x".repeat(OPERATOR_PASSWORD_MIN_LENGTH - 1)],
    ["too long", "y".repeat(OPERATOR_PASSWORD_MAX_LENGTH + 1)],
  ])("a password that is %s is refused, naming the variable and never echoing the value", (_name, value) => {
    const found = problems({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: value });
    expect(found.join("\n")).toContain("MANYFORGE_OPERATOR_PASSWORD must be 12 to 256 characters");
    expect(found.join("\n")).not.toContain(value);
  });

  test("the length bounds are inclusive", () => {
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: "a".repeat(OPERATOR_PASSWORD_MIN_LENGTH) }).mcp).toBeDefined();
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: "a".repeat(OPERATOR_PASSWORD_MAX_LENGTH) }).mcp).toBeDefined();
  });

  test("setting both the password and the hash is refused without echoing either", () => {
    const found = problems({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN, MANYFORGE_OPERATOR_PASSWORD_HASH: VALID });
    expect(found.join("\n")).toContain("MANYFORGE_OPERATOR_PASSWORD and MANYFORGE_OPERATOR_PASSWORD_HASH are mutually exclusive");
    expect(found.join("\n")).not.toContain(PLAIN);
    expect(found.join("\n")).not.toContain(VALID);
  });

  test("an invalid hash alone is still refused", () => {
    expect(problems({ ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD_HASH: "not-a-hash" }).join("\n")).toContain("MANYFORGE_OPERATOR_PASSWORD_HASH must be an argon2id PHC string");
  });

  test("the origins and static-token settings accept the plain password as the credential", () => {
    const base = { ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN };
    expect(loadConfig({ ...base, MANYFORGE_MCP_ALLOWED_ORIGINS: "https://claude.ai", MANYFORGE_MCP_ALLOW_STATIC_TOKENS: "1" }).mcp).toMatchObject({
      allowedOrigins: ["https://claude.ai"],
      allowStaticTokens: true,
    });
  });

  test("loadProcessConfig reads the env, then removes the plaintext password from it (also when the config is refused)", () => {
    const env: Record<string, string | undefined> = { ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN };
    expect(loadProcessConfig(env).mcp).toBeDefined();
    expect("MANYFORGE_OPERATOR_PASSWORD" in env).toBe(false);
    const refused: Record<string, string | undefined> = { ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD: PLAIN, MANYFORGE_OPERATOR_PASSWORD_HASH: VALID };
    expect(() => loadProcessConfig(refused)).toThrow(ConfigError);
    expect("MANYFORGE_OPERATOR_PASSWORD" in refused).toBe(false);
  });

  test("with the real process.env the password does not reach a child process", async () => {
    process.env.MANYFORGE_OPERATOR_PASSWORD = PLAIN;
    const saved = Object.fromEntries(Object.entries(GOOD_ENV).map(([key]) => [key, process.env[key]]));
    Object.assign(process.env, GOOD_ENV);
    try {
      expect(loadProcessConfig().mcp).toBeDefined();
      expect(process.env.MANYFORGE_OPERATOR_PASSWORD).toBeUndefined();
      const child = Bun.spawn(["env"], { stdout: "pipe", env: process.env });
      const out = await new Response(child.stdout).text();
      await child.exited;
      expect(out).not.toContain("MANYFORGE_OPERATOR_PASSWORD");
      expect(out).not.toContain(PLAIN);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      delete process.env.MANYFORGE_OPERATOR_PASSWORD;
    }
  });

  test("MANYFORGE_TRUSTED_PROXIES is top level and independent of auth, and the auth config stays compatible", () => {
    const config = loadConfig({ ...GOOD_ENV, MANYFORGE_TRUSTED_PROXIES: "10.0.0.1, ::1, 10.0.0.1" });
    expect(config.auth).toBeUndefined();
    expect(config.trustedProxies).toEqual(["10.0.0.1", "::1"]);
    const withAuth = loadConfig({
      ...GOOD_ENV,
      MANYFORGE_AUTH_DATABASE_URL: "postgres://admin:pw@localhost:5432/postgres",
      MANYFORGE_AUTH_KEY: "cd".repeat(32),
      MANYFORGE_TRUSTED_PROXIES: "10.0.0.1, ::1",
    });
    expect(withAuth.trustedProxies).toEqual(["10.0.0.1", "::1"]);
    expect(withAuth.auth?.trustedProxies).toEqual(["10.0.0.1", "::1"]);
  });

  test("an invalid proxy list is reported once, with or without auth", () => {
    const without = problems({ ...GOOD_ENV, MANYFORGE_TRUSTED_PROXIES: "not-an-ip" });
    expect(without.filter((p) => p.startsWith("MANYFORGE_TRUSTED_PROXIES"))).toHaveLength(1);
    expect(without.join("\n")).not.toContain("not-an-ip");
    const withAuth = problems({
      ...GOOD_ENV,
      MANYFORGE_AUTH_DATABASE_URL: "postgres://admin:pw@localhost:5432/postgres",
      MANYFORGE_AUTH_KEY: "cd".repeat(32),
      MANYFORGE_TRUSTED_PROXIES: "not-an-ip",
    });
    expect(withAuth.filter((p) => p.startsWith("MANYFORGE_TRUSTED_PROXIES"))).toHaveLength(1);
  });

  test("MANYFORGE_MCP_ALLOWED_ORIGINS: exact origins, https or loopback http, default empty, needs the hash", () => {
    const base = { ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD_HASH: VALID };
    expect(loadConfig({ ...base, MANYFORGE_MCP_ALLOWED_ORIGINS: "https://claude.ai, http://localhost:6274,https://claude.ai" }).mcp?.allowedOrigins).toEqual([
      "https://claude.ai",
      "http://localhost:6274",
    ]);
    for (const bad of ["http://claude.ai", "https://claude.ai/", "https://claude.ai/path", "claude.ai", "*", "https://a.example,", "ftp://x.example", "https://user@x.example"]) {
      const found = problems({ ...base, MANYFORGE_MCP_ALLOWED_ORIGINS: bad });
      expect([bad, found.join("\n").includes("MANYFORGE_MCP_ALLOWED_ORIGINS")]).toEqual([bad, true]);
    }
    expect(problems({ ...GOOD_ENV, MANYFORGE_MCP_ALLOWED_ORIGINS: "https://claude.ai" })).toContain(
      "MANYFORGE_MCP_ALLOWED_ORIGINS requires MANYFORGE_OPERATOR_PASSWORD or MANYFORGE_OPERATOR_PASSWORD_HASH",
    );
  });

  test("MANYFORGE_MCP_ALLOW_STATIC_TOKENS is off by default and only exactly 1 turns it on", () => {
    const base = { ...GOOD_ENV, MANYFORGE_OPERATOR_PASSWORD_HASH: VALID };
    expect(loadConfig(base).mcp?.allowStaticTokens).toBe(false);
    expect(loadConfig({ ...base, MANYFORGE_MCP_ALLOW_STATIC_TOKENS: "" }).mcp?.allowStaticTokens).toBe(false);
    expect(loadConfig({ ...base, MANYFORGE_MCP_ALLOW_STATIC_TOKENS: "1" }).mcp?.allowStaticTokens).toBe(true);
    for (const bad of ["true", "0", "yes", "2"]) {
      expect(problems({ ...base, MANYFORGE_MCP_ALLOW_STATIC_TOKENS: bad }).join("\n")).toContain("MANYFORGE_MCP_ALLOW_STATIC_TOKENS must be exactly");
    }
    expect(problems({ ...GOOD_ENV, MANYFORGE_MCP_ALLOW_STATIC_TOKENS: "1" })).toContain(
      "MANYFORGE_MCP_ALLOW_STATIC_TOKENS requires MANYFORGE_OPERATOR_PASSWORD or MANYFORGE_OPERATOR_PASSWORD_HASH",
    );
  });

  test("with TLS, the proxy list must contain Caddy's address when the operator password is set", () => {
    const tls = { ...GOOD_ENV, MANYFORGE_TLS_ASK_PORT: "8081", MANYFORGE_TLS_CA: "internal", MANYFORGE_OPERATOR_PASSWORD_HASH: VALID };
    expect(problems(tls).join("\n")).toContain("MANYFORGE_TRUSTED_PROXIES must include the MANYFORGE_LISTEN_ADDRESS");
    expect(loadConfig({ ...tls, MANYFORGE_TRUSTED_PROXIES: "127.0.0.1" }).mcp).toBeDefined();
  });
});
