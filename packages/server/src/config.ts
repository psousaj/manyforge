import { isIP } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { AUTH_ENV_NAMES, AuthConfigError, loadAuthConfig, type AuthConfig } from "@manyforge/auth-service";
import { DATA_ENV_NAMES, readDataEnabled } from "@manyforge/data-service";
import { assertManagementHostSeparate, assertSiteDomainSeparate, normalizeBaseDomain } from "@manyforge/gateway";

/** The only active mode this build implements (ADR 0007). Activation is an explicit opt-in. */
export const STATIC_MODE = "static-artifact-only";
/**
 * ADR 0007's off switch: both gateways keep serving, rollback and release listing keep working,
 * and anything that accepts new artifacts or new publications answers `503 static_mode_disabled`.
 */
export const DISABLED_MODE = "disabled";
export type ServerMode = typeof STATIC_MODE | typeof DISABLED_MODE;
export const DEFAULT_LISTEN_ADDRESS = "127.0.0.1";

export type ServerConfig = {
  readonly mode: ServerMode;
  /** Absolute, existing, operator-private directory holding the database and the artifact store. */
  readonly dataRoot: string;
  /** Host name (no port) of the management API. */
  readonly managementHost: string;
  /** Previews are served at `<id>.preview.<previewBaseDomain>`. */
  readonly previewBaseDomain: string;
  /** Production sites are served at `prj-<uuid>.<siteBaseDomain>`. */
  readonly siteBaseDomain: string;
  /** HMAC key for preview access tokens and cookies, at least 32 bytes. */
  readonly previewSecret: Uint8Array;
  readonly listenAddress: string;
  readonly listenPort: number;
  /** ManyForge Auth settings; absent when auth is not configured (its paths then answer 404). */
  readonly auth?: AuthConfig;
  /**
   * ManyForge Data is on (`MANYFORGE_DATA_ENABLED=1`). Present only together with `auth`, because data
   * identity comes from auth, and it raises the PostgreSQL connection requirement.
   */
  readonly dataEnabled?: true;
};

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid configuration:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

const KNOWN = new Set([
  "MANYFORGE_MODE",
  "MANYFORGE_DATA_ROOT",
  "MANYFORGE_MANAGEMENT_HOST",
  "MANYFORGE_PREVIEW_BASE_DOMAIN",
  "MANYFORGE_SITE_BASE_DOMAIN",
  "MANYFORGE_PREVIEW_SECRET",
  "MANYFORGE_LISTEN_ADDRESS",
  "MANYFORGE_LISTEN_PORT",
  // Owned and validated by @manyforge/auth-service (`loadAuthConfig`).
  ...AUTH_ENV_NAMES,
  // Owned and validated by @manyforge/data-service (`readDataEnabled`).
  ...DATA_ENV_NAMES,
]);

/**
 * Strict configuration from environment variables. Everything is required except
 * `MANYFORGE_LISTEN_ADDRESS`, which defaults to loopback (a documented safe default, never a
 * wildcard). Unknown `MANYFORGE_*` names are rejected so a typo cannot silently fall back. Error
 * messages name variables but never echo their values (the secret in particular).
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const problems: string[] = [];
  const need = (name: string): string | undefined => {
    const value = env[name];
    if (value === undefined || value === "") {
      problems.push(`${name} is required`);
      return undefined;
    }
    return value;
  };

  for (const name of Object.keys(env)) {
    if (name.startsWith("MANYFORGE_") && !KNOWN.has(name)) problems.push(`${name} is not a known setting`);
  }

  const mode = need("MANYFORGE_MODE");
  if (mode !== undefined && mode !== STATIC_MODE && mode !== DISABLED_MODE) {
    problems.push(`MANYFORGE_MODE must be exactly "${STATIC_MODE}" (explicit opt-in, ADR 0007) or "${DISABLED_MODE}"`);
  }

  const dataRoot = need("MANYFORGE_DATA_ROOT");
  if (dataRoot !== undefined && (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot)) {
    problems.push("MANYFORGE_DATA_ROOT must be a normalized absolute path");
  }

  const domain = (name: string): string | undefined => {
    const value = need(name);
    if (value === undefined) return undefined;
    try {
      const normalized = normalizeBaseDomain(value);
      if (isIP(normalized) !== 0 || /^[0-9.]+$/.test(normalized)) throw new TypeError("IP address");
      return normalized;
    } catch {
      problems.push(`${name} must be a DNS name (labels of a-z, 0-9, "-"; no scheme, port, trailing dot or IP)`);
      return undefined;
    }
  };
  const managementHost = domain("MANYFORGE_MANAGEMENT_HOST");
  const previewBaseDomain = domain("MANYFORGE_PREVIEW_BASE_DOMAIN");
  const siteBaseDomain = domain("MANYFORGE_SITE_BASE_DOMAIN");

  let previewSecret: Uint8Array | undefined;
  const secretHex = need("MANYFORGE_PREVIEW_SECRET");
  if (secretHex !== undefined) {
    if (!/^[0-9a-fA-F]{64,512}$/.test(secretHex) || secretHex.length % 2 !== 0) {
      problems.push("MANYFORGE_PREVIEW_SECRET must be hex-encoded, at least 32 bytes (64 hex characters)");
    } else {
      previewSecret = new Uint8Array(Buffer.from(secretHex, "hex"));
    }
  }

  let listenAddress = DEFAULT_LISTEN_ADDRESS;
  const address = env.MANYFORGE_LISTEN_ADDRESS;
  if (address !== undefined) {
    if (isIP(address) === 0) problems.push("MANYFORGE_LISTEN_ADDRESS must be an IPv4 or IPv6 literal");
    else listenAddress = address;
  }

  let listenPort: number | undefined;
  const portText = need("MANYFORGE_LISTEN_PORT");
  if (portText !== undefined) {
    const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : NaN;
    if (!(port >= 1 && port <= 65535)) problems.push("MANYFORGE_LISTEN_PORT must be an integer from 1 to 65535");
    else listenPort = port;
  }

  if (managementHost !== undefined && previewBaseDomain !== undefined) {
    try {
      assertManagementHostSeparate(managementHost, previewBaseDomain);
    } catch (error) {
      problems.push(`management host and preview base domain overlap: ${(error as Error).message}`);
    }
  }
  if (siteBaseDomain !== undefined) {
    try {
      assertSiteDomainSeparate(siteBaseDomain, {
        ...(previewBaseDomain !== undefined ? { previewBaseDomain } : {}),
        ...(managementHost !== undefined ? { managementHost } : {}),
      });
    } catch (error) {
      problems.push(`site base domain overlaps another domain: ${(error as Error).message}`);
    }
  }

  let auth: AuthConfig | undefined;
  try {
    auth = loadAuthConfig(env);
  } catch (error) {
    if (!(error instanceof AuthConfigError)) throw error;
    // Same rule as above: names only, never values (the auth messages already follow it).
    for (const problem of error.problems) {
      if (!problems.includes(problem)) problems.push(problem);
    }
  }

  const data = readDataEnabled(env);
  for (const problem of data.problems) problems.push(problem);
  if (data.enabled && auth === undefined) {
    problems.push(
      "MANYFORGE_DATA_ENABLED requires ManyForge Auth (MANYFORGE_AUTH_DATABASE_URL and MANYFORGE_AUTH_KEY)",
    );
  }

  if (
    problems.length > 0 ||
    dataRoot === undefined ||
    managementHost === undefined ||
    previewBaseDomain === undefined ||
    siteBaseDomain === undefined ||
    previewSecret === undefined ||
    listenPort === undefined
  ) {
    throw new ConfigError(problems);
  }
  return {
    mode: mode as ServerMode,
    dataRoot,
    managementHost,
    previewBaseDomain,
    siteBaseDomain,
    previewSecret,
    listenAddress,
    listenPort,
    ...(auth !== undefined ? { auth } : {}),
    ...(data.enabled ? { dataEnabled: true as const } : {}),
  };
}
