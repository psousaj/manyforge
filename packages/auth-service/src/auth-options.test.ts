import { describe, expect, test } from "bun:test";
import type { Dialect } from "kysely";
import {
  assertSafeBetterAuthEnvironment,
  AUTH_BASE_PATH,
  AUTH_COOKIE_NAME_PREFIX,
  AUTH_COOKIE_PREFIX,
  runtimeOptions,
  schemaOptions,
} from "./auth-options";
import { redactLog } from "./instance-manager";
import { ProcessRateLimiter } from "./rate-limit";

const dialect = {} as Dialect;
const ORIGIN = "https://prj-123e4567-e89b-42d3-a456-426614174000.sites.example.com";
const build = (providers: Parameters<typeof runtimeOptions>[0]["providers"] = []) =>
  runtimeOptions({
    dialect,
    siteOrigin: ORIGIN,
    secret: { version: 1, value: "s".repeat(64) },
    providers,
    rateLimitStorage: new ProcessRateLimiter().storageFor("p"),
    log: () => {},
  });

describe("runtimeOptions", () => {
  test("does not change what the migrations see: same database, email/password stays enabled", () => {
    const schema = schemaOptions(dialect);
    const runtime = build();
    expect(runtime.database).toEqual(schema.database as never);
    expect(runtime.emailAndPassword?.enabled).toBe(true);
    // Nothing that adds tables or columns.
    for (const key of ["plugins", "user", "session", "verification", "secondaryStorage"] as const) {
      expect(runtime[key]).toBeUndefined();
    }
    expect(Object.keys(runtime.account ?? {})).toEqual(["encryptOAuthTokens"]);
    expect(runtime.rateLimit?.storage).toBeUndefined(); // "database" would add a table
  });

  test("every environment-dependent default is set explicitly", () => {
    const o = build();
    expect(o.baseURL).toBe(ORIGIN);
    expect(o.basePath).toBe(AUTH_BASE_PATH);
    expect(o.secrets).toEqual([{ version: 1, value: "s".repeat(64) }]);
    expect(o.secret).toBe("s".repeat(64)); // so no BETTER_AUTH_SECRET / AUTH_SECRET is ever consulted
    expect(o.onAPIError).toEqual({ throw: true, errorURL: "/" });
    expect(o.telemetry).toEqual({ enabled: false });
    expect(o.rateLimit).toMatchObject({ enabled: true, window: 10, max: 100 });
    expect(o.rateLimit?.customRules?.["/sign-up/email"]).toEqual({ window: 60, max: 5 });
    expect(o.advanced).toMatchObject({
      // `__Host-` names (Secure, Path=/, no Domain) come from the prefix and the explicit attributes: Better Auth adds `__Secure-` in
      // front of a name when useSecureCookies is on, and a `__Secure-` cookie can be shadowed by a sibling host's `Domain` cookie.
      useSecureCookies: false,
      cookiePrefix: AUTH_COOKIE_PREFIX,
      defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: "lax", path: "/" },
      disableCSRFCheck: false,
      disableOriginCheck: false,
      trustedProxyHeaders: false,
      ipAddress: { ipAddressHeaders: ["x-manyforge-client-ip"] },
      crossSubDomainCookies: { enabled: false },
      database: { validateSchema: true },
    });
    expect(o.account?.encryptOAuthTokens).toBe(true);
    expect(o.emailAndPassword).toMatchObject({ minPasswordLength: 8, maxPasswordLength: 128, autoSignIn: true });
  });

  test("trusted origins are the site and the request's own origin, never a wildcard", async () => {
    const o = build();
    const fn = o.trustedOrigins as (request?: Request) => Promise<string[]> | string[];
    expect(await fn(undefined)).toEqual([ORIGIN]);
    const preview = "https://0123456789abcdef0123456789abcdef.preview.example.com";
    expect(await fn(new Request(`${preview}/api/auth/sign-in/email`))).toEqual([ORIGIN, preview]);
    expect(JSON.stringify(o)).not.toContain("*");
    expect(typeof (o.baseURL as unknown)).toBe("string");
  });

  test("providers get the site's callback URL as the full redirect URI", () => {
    const o = build([
      { provider: "google", clientId: "gid", clientSecret: "gs" },
      { provider: "github", clientId: "hid", clientSecret: "hs" },
    ]);
    expect(o.socialProviders).toEqual({
      google: { clientId: "gid", clientSecret: "gs", redirectURI: `${ORIGIN}/api/auth/callback/google` },
      github: { clientId: "hid", clientSecret: "hs", redirectURI: `${ORIGIN}/api/auth/callback/github` },
    });
  });
});

describe("logger", () => {
  test("keeps only warnings and errors, and sits at a level that keeps Better Auth off its global console logger", () => {
    const lines: string[] = [];
    const o = runtimeOptions({
      dialect,
      siteOrigin: ORIGIN,
      secret: { version: 1, value: "s".repeat(64) },
      providers: [],
      rateLimitStorage: new ProcessRateLimiter().storageFor("p"),
      log: (level, message) => lines.push(`${level}:${message}`),
    });
    expect(o.logger?.level).toBe("info"); // error/warn/debug would route API errors to the global logger
    for (const level of ["debug", "info", "warn", "error"] as const) o.logger?.log?.(level, level);
    expect(lines).toEqual(["warn:warn", "error:error"]);
  });
});

describe("assertSafeBetterAuthEnvironment", () => {
  test("refuses variables that would override the explicit options", () => {
    expect(() => assertSafeBetterAuthEnvironment({})).not.toThrow();
    expect(() => assertSafeBetterAuthEnvironment({ BETTER_AUTH_TELEMETRY: "" })).not.toThrow();
    expect(() => assertSafeBetterAuthEnvironment({ BETTER_AUTH_TELEMETRY: "1" })).toThrow("BETTER_AUTH_TELEMETRY");
    expect(() => assertSafeBetterAuthEnvironment({ BETTER_AUTH_TRUSTED_ORIGINS: "https://evil.example" })).toThrow(
      "BETTER_AUTH_TRUSTED_ORIGINS",
    );
    for (const name of ["BETTER_AUTH_SECRET", "AUTH_SECRET", "BETTER_AUTH_SECRETS"]) {
      expect(() => assertSafeBetterAuthEnvironment({ [name]: "1:abc" })).toThrow(name);
      expect(() => assertSafeBetterAuthEnvironment({ [name]: "" })).not.toThrow();
    }
    // The message names variables, never their values.
    try {
      assertSafeBetterAuthEnvironment({ BETTER_AUTH_SECRET: "super-secret-value" });
    } catch (error) {
      expect((error as Error).message).not.toContain("super-secret-value");
    }
  });
});

describe("redactLog", () => {
  test("never throws and always returns a string, whatever Better Auth passes as a message", () => {
    const hostile = {
      toString() {
        throw new Error("boom");
      },
    };
    const error = Object.assign(new Error("postgres://u:pw@h/db failed"), { code: "28P01" });
    for (const value of [undefined, null, 0, 42n, true, Symbol("s"), {}, [], ["a"], hostile, Object.create(null), error]) {
      const line = redactLog(value);
      expect(typeof line).toBe("string");
      expect(line).not.toContain("pw@h");
    }
    expect(redactLog(undefined)).toBe("undefined");
    expect(redactLog(error)).toBe("Error"); // an Error is reduced to its class
    expect(redactLog(hostile)).toBe("[unprintable]");
  });

  test("removes connection strings, long token-like strings and control characters", () => {
    const line = redactLog("failed postgres://mfa_x_rt:hunter2@db:5432/mfa_x token=abcdefghijklmnopqrstuvwxyz0123456789ABCD\nforged: line");
    expect(line).not.toContain("hunter2");
    expect(line).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThanOrEqual(300);
  });

  test("the session cookie is __Host-mf_auth.session_token: Secure, Path=/, no Domain, so no sibling host can set or shadow it", async () => {
    const { getCookies } = await import("better-auth/cookies");
    const cookies = getCookies(build());
    for (const cookie of [cookies.sessionToken, cookies.sessionData, cookies.dontRememberToken]) {
      expect(cookie.name.startsWith("__Host-mf_auth.")).toBe(true);
      expect(cookie.name.startsWith("__Secure-")).toBe(false);
      expect(cookie.attributes).toMatchObject({ secure: true, path: "/", httpOnly: true, sameSite: "lax" });
      expect(cookie.attributes.domain).toBeUndefined(); // __Host- forbids it
    }
    expect(cookies.sessionToken.name).toBe("__Host-mf_auth.session_token");
    expect(AUTH_COOKIE_NAME_PREFIX).toBe("__Host-mf_auth.");
  });
});
