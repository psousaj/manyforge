import type { BetterAuthOptions } from "better-auth";
import type { Dialect } from "kysely";
import type { AuthProvider } from "@manyforge/storage";
import type { RateLimitStorage } from "./rate-limit";

/** Schema (namespace) inside each project database that holds Better Auth's tables. */
export const AUTH_SCHEMA = "auth";
/** Where Better Auth is mounted on every site and preview host. */
export const AUTH_BASE_PATH = "/api/auth";
/**
 * Cookie names are `__Host-mf_auth.<name>`: the browser accepts a `__Host-` cookie only with `Secure`, `Path=/` and no
 * `Domain`, so it is host-only and no sibling host (on the flat layout, another tenant's site) can set or shadow it with
 * a `Domain` cookie. A `__Secure-` name could be shadowed that way. The gateway only lets cookies with this prefix through.
 */
export const AUTH_COOKIE_PREFIX = "__Host-mf_auth";
export const AUTH_COOKIE_NAME_PREFIX = `${AUTH_COOKIE_PREFIX}.`;
/** The only header Better Auth reads the client address from. The gateway sets it; clients cannot. */
export const CLIENT_IP_HEADER = "x-manyforge-client-ip";

/**
 * The part of the Better Auth configuration that determines the database schema. Provisioning
 * migrates with exactly this, and the runtime instance ({@link runtimeOptions}) extends it without
 * changing the schema-relevant parts, so migrations and runtime cannot disagree.
 *
 * Email/password is on and sign-up stays open (ADR 0008 owner decisions). Better Auth is an
 * internal engine: projects never see or configure these options.
 */
export function schemaOptions(dialect: Dialect): BetterAuthOptions {
  return {
    database: { dialect, type: "postgres", schemaName: AUTH_SCHEMA },
    emailAndPassword: { enabled: true },
    logger: { level: "error" },
  };
}

export type RuntimeProvider = {
  readonly provider: AuthProvider;
  readonly clientId: string;
  readonly clientSecret: string;
};

export type RuntimeOptionsInput = {
  readonly dialect: Dialect;
  /** `https://prj-<uuid>.<siteBase>`: the origin cookies, redirects and OAuth callbacks use. */
  readonly siteOrigin: string;
  readonly secret: { readonly version: number; readonly value: string };
  readonly providers: readonly RuntimeProvider[];
  readonly rateLimitStorage: RateLimitStorage;
  /** `message` is whatever Better Auth passed; it is not guaranteed to be a string. */
  readonly log: (level: string, message: unknown, ...args: unknown[]) => void;
};

/**
 * Everything that is not the schema. Every option that could otherwise depend on the environment
 * (`NODE_ENV`, `BETTER_AUTH_*`) is set explicitly: with `NODE_ENV=test`, Better Auth would turn
 * the origin check off and with anything but `production` it would turn rate limiting off. Names
 * were checked against better-auth 1.7.30's `BetterAuthOptions`.
 *
 * `trustedOrigins` is the site origin plus the origin of the request itself. The gateway rebuilds
 * the request URL from the validated host, so the second entry is always this project's own site
 * or preview host, never an attacker-chosen one; an `Origin` of any other project is rejected.
 * There is no wildcard and no `allowedHosts`: the base URL is static.
 */
export function runtimeOptions(input: RuntimeOptionsInput): BetterAuthOptions {
  const base = schemaOptions(input.dialect);
  const siteOrigin = input.siteOrigin;
  const socialProviders: Record<string, { clientId: string; clientSecret: string; redirectURI: string }> = {};
  for (const provider of input.providers) {
    socialProviders[provider.provider] = {
      clientId: provider.clientId,
      clientSecret: provider.clientSecret,
      // `redirectURI` is the full callback URL and overrides the one Better Auth derives.
      redirectURI: `${siteOrigin}${AUTH_BASE_PATH}/callback/${provider.provider}`,
    };
  }
  return {
    // Schema-relevant, unchanged:
    database: base.database,
    // Extends `emailAndPassword: { enabled: true }` with settings that do not touch the schema.
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true,
      requireEmailVerification: false,
    },
    baseURL: siteOrigin,
    basePath: AUTH_BASE_PATH,
    // `secrets` carries the version; `secret` is the same value so that no environment variable
    // (BETTER_AUTH_SECRET, AUTH_SECRET) is ever consulted, as a legacy fallback or otherwise.
    secret: input.secret.value,
    secrets: [{ version: input.secret.version, value: input.secret.value }],
    socialProviders,
    trustedOrigins: (request) => (request ? [siteOrigin, new URL(request.url).origin] : [siteOrigin]),
    rateLimit: {
      enabled: true,
      window: 10,
      max: 100,
      customStorage: input.rateLimitStorage,
      // Better Auth already limits /sign-in/* and /sign-up/* to 3 per 10 s per address and path.
      // Sign-up is the abusable one, so it also gets a longer horizon.
      customRules: { "/sign-up/email": { window: 60, max: 5 } },
    },
    account: { encryptOAuthTokens: true },
    advanced: {
      // Better Auth puts `__Secure-` in front of every name when this is on, which would give `__Secure-__Host-...`.
      // The `Secure` attribute comes from `defaultCookieAttributes` instead, and the `__Host-` name from the prefix.
      useSecureCookies: false,
      cookiePrefix: AUTH_COOKIE_PREFIX,
      disableCSRFCheck: false,
      disableOriginCheck: false,
      trustedProxyHeaders: false,
      crossSubDomainCookies: { enabled: false },
      defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: "lax", path: "/" },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER], disableIpTracking: false },
      database: { validateSchema: true },
    },
    telemetry: { enabled: false },
    // Errors are not logged by Better Auth: an APIError still becomes its HTTP response (better-call
    // turns it into one), and every other error propagates out of `handler()` to the instance
    // manager, which logs a redacted diagnostic and answers a generic 500. Without this, Better
    // Auth writes API error messages to its global console logger and `# SERVER_ERROR:` plus the
    // raw error object to `console.error`.
    // `errorURL` fixes /api/auth/error (and the OAuth error redirect) to the behaviour Better Auth
    // only has when NODE_ENV=production: a redirect to `/?error=...`. Otherwise it renders an HTML
    // page outside production.
    onAPIError: { throw: true, errorURL: "/" },
    // Better Auth writes some errors (an API error's message) to its *global* console logger, but
    // only when `level` is error, warn or debug. At `info` those lines are not written at all and
    // everything else goes through `log`, where only warnings and errors are kept (the info lines
    // would repeat request-supplied values).
    logger: {
      level: "info",
      disableColors: true,
      log: (level, message, ...args) => {
        if (level === "error" || level === "warn") input.log(level, message, ...args);
      },
    },
  };
}

/**
 * Environment variables Better Auth reads in addition to its options. `BETTER_AUTH_TELEMETRY`
 * turns telemetry on and `BETTER_AUTH_TRUSTED_ORIGINS` adds trusted origins whatever the options
 * say; the three secret variables would be a second, process-wide source of key material next to
 * the per-project secret. ManyForge refuses to run with any of them set rather than silently
 * weaken a guarantee.
 */
export const FORBIDDEN_BETTER_AUTH_ENV = [
  "BETTER_AUTH_TELEMETRY",
  "BETTER_AUTH_TRUSTED_ORIGINS",
  "BETTER_AUTH_SECRET",
  "AUTH_SECRET",
  "BETTER_AUTH_SECRETS",
] as const;

export function assertSafeBetterAuthEnvironment(env: Readonly<Record<string, string | undefined>>): void {
  const forbidden = FORBIDDEN_BETTER_AUTH_ENV.filter(
    (name) => env[name] !== undefined && env[name] !== "",
  );
  if (forbidden.length > 0) {
    throw new Error(`${forbidden.join(", ")} must not be set: ManyForge configures Better Auth itself`);
  }
}
