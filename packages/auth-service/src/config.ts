import { isIP } from "node:net";
import { MIN_KEY_BYTES } from "./crypto";

export const AUTH_ENV_NAMES = ["MANYFORGE_AUTH_DATABASE_URL", "MANYFORGE_AUTH_KEY", "MANYFORGE_TRUSTED_PROXIES"] as const;
const KNOWN: ReadonlySet<string> = new Set(AUTH_ENV_NAMES);
const MAX_PROXIES = 64;

export type AuthConfig = {
  /**
   * PostgreSQL URL of the platform admin role (CREATEDB + CREATEROLE, neither superuser nor
   * BYPASSRLS; verified when provisioning). Its database is only the maintenance database.
   * Non-enumerable so logging or serializing the config cannot leak the password.
   */
  readonly databaseUrl: string;
  /** Master key for secrets stored in the control plane, at least 32 bytes. Non-enumerable. */
  readonly authKey: Uint8Array;
  /** IP literals of reverse proxies whose forwarded client address may be trusted. */
  readonly trustedProxies: readonly string[];
};

export class AuthConfigError extends Error {
  override readonly name = "AuthConfigError";
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid auth configuration:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/**
 * The directory of a PostgreSQL unix socket written as a URL host: a percent-encoded absolute path
 * (`postgres://u:p@%2Frun%2Fmanyforge-pg/postgres`), or `undefined` when the host is not one. Only a plain, normalized path of
 * `[A-Za-z0-9._-]` segments qualifies (no `..`, no empty segment, no trailing slash, no NUL or other control character), and the
 * host must be written in its encoded form so it cannot be mistaken for a DNS name. A socket is local by construction.
 */
export function socketDirectoryOf(hostname: string): string | undefined {
  if (!/^(?:%2[fF][A-Za-z0-9._-]+)+$/.test(hostname)) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(hostname);
  } catch {
    return undefined;
  }
  const segments = path.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return path;
}

function isUsableDatabaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return false;
  if (url.hostname === "" || url.username === "" || url.password === "") return false;
  if (url.hash !== "") return false;
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  } catch {
    return false; // malformed percent-encoding
  }
  if (database === "" || database.includes("/")) return false;
  // Only sslmode is understood; any other parameter could silently change connection behaviour.
  const seen = new Set<string>();
  for (const [key, val] of url.searchParams) {
    if (key !== "sslmode" || seen.has(key) || !["disable", "require", "verify-ca", "verify-full"].includes(val)) return false;
    seen.add(key);
  }
  // A unix socket never leaves the machine, so TLS is neither needed nor possible there: sslmode must then be absent or `disable`.
  if (socketDirectoryOf(url.hostname) !== undefined) {
    const mode = url.searchParams.get("sslmode");
    return mode === null || mode === "disable";
  }
  // Credentials and tenant secrets cross this link: off the local machine it must be verified TLS.
  if (!isLoopbackHost(url.hostname) && url.searchParams.get("sslmode") !== "verify-full") return false;
  return true;
}

/**
 * Strict, all-or-nothing auth configuration. Returns `undefined` when neither
 * `MANYFORGE_AUTH_DATABASE_URL` nor `MANYFORGE_AUTH_KEY` is set (ManyForge Auth stays off); when
 * either is set both must be valid. **An empty value means unset**, for all three variables: a deployment
 * platform that passes every declared variable (docker compose, Coolify) hands over empty strings for the ones
 * an operator left blank, and the compose file builds the database URL from the PostgreSQL password, which is
 * empty when PostgreSQL is not in use. `MANYFORGE_TRUSTED_PROXIES` is optional and always validated when set.
 * Unknown `MANYFORGE_AUTH_*` names are rejected so a typo cannot silently fall back. Messages name
 * variables, never their values.
 *
 * This validates only the auth settings; the server's own config owns the rest of `MANYFORGE_*`
 * (the server's `loadConfig` calls this and lists `AUTH_ENV_NAMES` among its known settings).
 */
export function loadAuthConfig(env: Readonly<Record<string, string | undefined>>): AuthConfig | undefined {
  const problems: string[] = [];

  for (const name of Object.keys(env)) {
    if (name.startsWith("MANYFORGE_AUTH_") && !KNOWN.has(name)) problems.push(`${name} is not a known setting`);
  }

  const url = env.MANYFORGE_AUTH_DATABASE_URL === "" ? undefined : env.MANYFORGE_AUTH_DATABASE_URL;
  const keyHex = env.MANYFORGE_AUTH_KEY === "" ? undefined : env.MANYFORGE_AUTH_KEY;
  const enabled = url !== undefined || keyHex !== undefined;

  let databaseUrl: string | undefined;
  let authKey: Uint8Array | undefined;
  if (enabled) {
    if (url === undefined) problems.push("MANYFORGE_AUTH_DATABASE_URL is required");
    else if (!isUsableDatabaseUrl(url)) {
      problems.push(
        "MANYFORGE_AUTH_DATABASE_URL must be a postgres:// URL with user, password, host and database (only the sslmode parameter is allowed; a non-loopback host requires sslmode=verify-full; a percent-encoded socket directory host such as %2Frun%2Fmanyforge-pg is local and takes no sslmode but disable)",
      );
    } else databaseUrl = url;

    if (keyHex === undefined) problems.push("MANYFORGE_AUTH_KEY is required");
    else if (
      !/^[0-9a-fA-F]+$/.test(keyHex) ||
      keyHex.length % 2 !== 0 ||
      keyHex.length < MIN_KEY_BYTES * 2 ||
      keyHex.length > 1024
    ) {
      problems.push(`MANYFORGE_AUTH_KEY must be hex-encoded, at least ${MIN_KEY_BYTES} bytes (${MIN_KEY_BYTES * 2} hex characters)`);
    } else authKey = new Uint8Array(Buffer.from(keyHex, "hex"));
  }

  const trustedProxies: string[] = [];
  const proxies = env.MANYFORGE_TRUSTED_PROXIES === "" ? undefined : env.MANYFORGE_TRUSTED_PROXIES;
  if (proxies !== undefined) {
    const items = proxies.split(",").map((item) => item.trim());
    if (items.some((item) => item === "" || isIP(item) === 0) || items.length > MAX_PROXIES) {
      problems.push(
        `MANYFORGE_TRUSTED_PROXIES must be a comma-separated list of 1-${MAX_PROXIES} IPv4 or IPv6 literals`,
      );
    } else {
      for (const item of items) if (!trustedProxies.includes(item)) trustedProxies.push(item);
    }
  }

  if (problems.length > 0) throw new AuthConfigError(problems);
  if (!enabled || databaseUrl === undefined || authKey === undefined) return undefined;

  const config = { trustedProxies: Object.freeze(trustedProxies) } as { trustedProxies: readonly string[] };
  Object.defineProperty(config, "databaseUrl", { value: databaseUrl, enumerable: false });
  Object.defineProperty(config, "authKey", { value: authKey, enumerable: false });
  return Object.freeze(config) as AuthConfig;
}
