import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { MIN_KEY_BYTES, parseHexKey } from "@manyforge/secrets";
import { DEFAULT_ARTIFACT_LIMITS, DEFAULT_BLOB_CACHE_BYTES } from "@manyforge/artifacts";
import { AUTH_ENV_NAMES, AuthConfigError, loadAuthConfig, type AuthConfig } from "@manyforge/auth-service";
import { DATA_ENV_NAMES, readDataEnabled } from "@manyforge/data-service";
import {
  assertFlatLayout,
  assertManagementHostSeparate,
  assertSiteDomainSeparate,
  canonicalIp,
  normalizeBaseDomain,
  type HostLayout,
} from "@manyforge/gateway";
import { HOSTING_ENV_NAMES, HostingConfigError, readHostingConfig, type HostingConfig } from "@manyforge/hosting";
import {
  hashOperatorPasswordSync,
  isAcceptableOperatorPasswordHash,
  OPERATOR_PASSWORD_MAX_LENGTH,
  OPERATOR_PASSWORD_MIN_LENGTH,
} from "./operator-password";
import { DOMAIN_ENV_NAMES, readDomains, type DomainsConfig } from "./domains/config";

export { DOMAIN_ENV_NAMES, type DomainsConfig } from "./domains/config";

/** The only active mode this build implements (ADR 0007). Activation is an explicit opt-in. */
export const STATIC_MODE = "static-artifact-only";
/**
 * ADR 0007's off switch: both gateways keep serving, rollback and release listing keep working,
 * and anything that accepts new artifacts or new publications answers `503 static_mode_disabled`.
 */
export const DISABLED_MODE = "disabled";
/**
 * ADR 0012: static and dynamic pre-built artifacts; dynamic code runs only in BoxLite microVMs. The value is
 * accepted by `loadConfig` so the variables of the hosting runtime can be added to it; `startServer` refuses it
 * until that runtime is wired (see `assertHostingRuntimeAvailable`).
 */
export const ARTIFACT_HOSTING_MODE = "artifact-hosting";
export type ServerMode = typeof STATIC_MODE | typeof DISABLED_MODE | typeof ARTIFACT_HOSTING_MODE;
export const DEFAULT_LISTEN_ADDRESS = "127.0.0.1";

/** Certificate authority the generated Caddy configuration asks (ADR 0004). */
export const TLS_CAS = ["letsencrypt", "letsencrypt-staging", "internal"] as const;
export type TlsCa = (typeof TLS_CAS)[number];

/**
 * TLS in front of the listener. Caddy terminates TLS and proxies to the loopback listener; ManyForge
 * answers Caddy's on-demand `ask` on a second loopback-only listener. Present only when
 * `MANYFORGE_TLS_ASK_PORT` is set.
 */
export type TlsConfig = {
  /** Port of the loopback-only listener that answers Caddy's `ask` requests. */
  readonly askPort: number;
  readonly ca: TlsCa;
  /** ACME account email; required for the Let's Encrypt CAs. */
  readonly acmeEmail?: string;
  /** Ports Caddy listens on (the generated configuration only). */
  readonly httpPort: number;
  readonly httpsPort: number;
  /** Absolute directory for Caddy's certificate storage; absent means Caddy's own default. */
  readonly caddyStorage?: string;
};

export const TLS_ENV_NAMES = [
  "MANYFORGE_TLS_ASK_PORT",
  "MANYFORGE_TLS_CA",
  "MANYFORGE_TLS_ACME_EMAIL",
  "MANYFORGE_TLS_HTTP_PORT",
  "MANYFORGE_TLS_HTTPS_PORT",
  "MANYFORGE_TLS_CADDY_STORAGE",
] as const;

/**
 * The remote MCP authorization server (`MANYFORGE_OPERATOR_PASSWORD` or `MANYFORGE_OPERATOR_PASSWORD_HASH`).
 * Absent means every OAuth, well-known and `/mcp` path answers 404.
 */
export type McpConfig = {
  /**
   * argon2id PHC string of the operator password (given, or computed at startup from `MANYFORGE_OPERATOR_PASSWORD`,
   * whose plaintext is never kept). Non-enumerable: logging the config cannot leak it.
   */
  readonly operatorPasswordHash: string;
  /** Exact `Origin` values (besides requests with none) the `/mcp` endpoint accepts; empty by default. */
  readonly allowedOrigins: readonly string[];
  /**
   * `MANYFORGE_MCP_ALLOW_STATIC_TOKENS=1`: let `/mcp` also accept the long-lived `mfk_` API tokens. Off
   * by default, because those never expire and are not bound to a resource.
   */
  readonly allowStaticTokens: boolean;
};

export const MCP_ENV_NAMES = [
  "MANYFORGE_OPERATOR_PASSWORD",
  "MANYFORGE_OPERATOR_PASSWORD_HASH",
  "MANYFORGE_MCP_ALLOWED_ORIGINS",
  "MANYFORGE_MCP_ALLOW_STATIC_TOKENS",
] as const;


/**
 * Artifact blobs in S3-compatible object storage (`MANYFORGE_BLOB_STORE=s3`, ADR 0011). Absent means the
 * filesystem store. The credentials live in private fields behind prototype getters, so they are not own
 * properties at all: `JSON.stringify`, `Object.keys`, spreading and Bun's `inspect`/`console.log` of the
 * config cannot show them (non-enumerable properties would not be enough: Bun's `inspect` prints those).
 */
export type S3BlobStoreConfig = {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  /** Upper bound in bytes of the local verified blob cache. */
  readonly cacheBytes: number;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
};

class S3BlobStoreSettings implements S3BlobStoreConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly cacheBytes: number;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  constructor(values: S3BlobStoreConfig) {
    this.endpoint = values.endpoint;
    this.bucket = values.bucket;
    this.region = values.region;
    this.cacheBytes = values.cacheBytes;
    this.#accessKeyId = values.accessKeyId;
    this.#secretAccessKey = values.secretAccessKey;
    Object.freeze(this);
  }
  get accessKeyId(): string {
    return this.#accessKeyId;
  }
  get secretAccessKey(): string {
    return this.#secretAccessKey;
  }
}

/**
 * `MANYFORGE_SECRETS_KEY` (ADR 0012): the master key of per-project environment values, hex, at least 32 bytes.
 * Like the S3 credentials it lives in a private field behind a prototype getter, so `JSON.stringify`, `Object.keys`,
 * spreading and Bun's `inspect` of the configuration cannot show it.
 */
export type SecretsKeyConfig = {
  /** The raw key bytes (a copy each time). */
  readonly masterKey: Uint8Array;
};

class SecretsKeySettings implements SecretsKeyConfig {
  readonly #masterKey: Uint8Array;
  constructor(masterKey: Uint8Array) {
    this.#masterKey = new Uint8Array(masterKey);
    Object.freeze(this);
  }
  get masterKey(): Uint8Array {
    return new Uint8Array(this.#masterKey);
  }
}

export const SECRETS_ENV_NAMES = ["MANYFORGE_SECRETS_KEY"] as const;

export const BLOB_ENV_NAMES = [
  "MANYFORGE_BLOB_STORE",
  "MANYFORGE_S3_ENDPOINT",
  "MANYFORGE_S3_BUCKET",
  "MANYFORGE_S3_REGION",
  "MANYFORGE_S3_ACCESS_KEY_ID",
  "MANYFORGE_S3_SECRET_ACCESS_KEY",
  "MANYFORGE_BLOB_CACHE_BYTES",
] as const;
const S3_ENV_NAMES = BLOB_ENV_NAMES.filter((name) => name !== "MANYFORGE_BLOB_STORE");
/** The cache must hold the largest admissible file; the ceiling only catches typos. */
const MIN_BLOB_CACHE_BYTES = DEFAULT_ARTIFACT_LIMITS.maxFileBytes;
const MAX_BLOB_CACHE_BYTES = 2 ** 40;

export type ServerConfig = {
  readonly mode: ServerMode;
  /** Absolute, existing, operator-private directory holding the database and the artifact store. */
  readonly dataRoot: string;
  /** Host name (no port) of the management API. */
  readonly managementHost: string;
  /**
   * How hosts sit under the base domains (`MANYFORGE_HOST_LAYOUT`). `nested` (default): previews at
   * `<id>.preview.<previewBaseDomain>`. `flat`: one shared base domain
   * (`MANYFORGE_BASE_DOMAIN`), previews at `pv-<id>.<base>`, sites at `prj-<uuid>.<base>` and
   * management one label under it; `previewBaseDomain` and `siteBaseDomain` both equal that base.
   */
  readonly hostLayout: HostLayout;
  /** Previews are served at `<id>.preview.<previewBaseDomain>` (flat: `pv-<id>.<previewBaseDomain>`). */
  readonly previewBaseDomain: string;
  /** Production sites are served at `<site slug | s-<id> | prj-<uuid>>.<siteBaseDomain>`. */
  readonly siteBaseDomain: string;
  /**
   * `MANYFORGE_SITE_RESERVED_LABELS`: lowercase host labels no project may take as its site slug, on top of the built-in list and the
   * management host's first label (the operator's other subdomains of the shared base domain, for example `memory`).
   */
  readonly siteReservedLabels?: readonly string[];
  /** HMAC key for preview access tokens and cookies, at least 32 bytes. */
  readonly previewSecret: Uint8Array;
  readonly listenAddress: string;
  readonly listenPort: number;
  /** ManyForge Auth settings; absent when auth is not configured (its paths then answer 404). */
  readonly auth?: AuthConfig;
  /**
   * `MANYFORGE_TRUSTED_PROXIES`: IP literals of reverse proxies whose `X-Forwarded-For` may be believed.
   * Independent of auth (the OAuth throttles use it too); `auth.trustedProxies` holds the same list.
   */
  readonly trustedProxies: readonly string[];
  /** Remote MCP authorization server; absent when `MANYFORGE_OPERATOR_PASSWORD_HASH` is not set. */
  readonly mcp?: McpConfig;
  /**
   * ManyForge Data is on (`MANYFORGE_DATA_ENABLED=1`). Present only together with `auth`, because data
   * identity comes from auth, and it raises the PostgreSQL connection requirement.
   */
  readonly dataEnabled?: true;
  /**
   * Per-project app databases (ADR 0014; `MANYFORGE_APP_DATABASE_ADDRESS`). Present only together with `auth` (the platform PostgreSQL
   * admin URL) and `artifact-hosting` mode (the secrets key that seals the database passwords, and the workloads that use them).
   */
  readonly appDatabase?: AppDatabaseConfig;
  /** TLS termination by Caddy; absent means plain HTTP on the listener only. */
  readonly tls?: TlsConfig;
  /** Artifact blobs in S3-compatible object storage; absent means the filesystem store (the default). */
  readonly blobStore?: S3BlobStoreConfig;
  /** Master key of per-project environment values; present exactly in `artifact-hosting` mode (ADR 0012). */
  readonly secretsKey?: SecretsKeyConfig;
  /** The hosting runtime; present exactly in `artifact-hosting` mode (ADR 0012). */
  readonly runtime?: RuntimeConfig;
  /** Customer-owned domains (issue #15); absent means the feature is off (the domain routes answer `503 domains_unavailable`). */
  readonly domains?: DomainsConfig;
};

export const APP_DATABASE_ENV_NAMES = ["MANYFORGE_APP_DATABASE_ADDRESS"] as const;
/** The database gate listens on PostgreSQL's usual port; tenants are given an address, never a port (the sandbox opens an address). */
export const APP_DATABASE_PORT = 5432;

/** Per-project app databases (ADR 0014). */
export type AppDatabaseConfig = {
  /** The gate's address as a tenant microVM reaches it: an RFC 1918 IPv4 literal. Tenant connection URLs use it as the host. */
  readonly address: string;
  readonly port: typeof APP_DATABASE_PORT;
};

/** True for a canonical dotted-quad IPv4 literal (no leading zeros) inside 10/8, 172.16/12 or 192.168/16. */
function isPrivateIpv4(value: string): boolean {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value)) return false;
  const octets = value.split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * `MANYFORGE_APP_DATABASE_ADDRESS` (empty = unset = app databases off): the database gate's RFC 1918 IPv4 address. It requires ManyForge
 * Auth (the platform PostgreSQL URL) and `artifact-hosting` mode (no workload runs without it, and the passwords are sealed with its key).
 */
function readAppDatabase(
  env: Readonly<Record<string, string | undefined>>,
  mode: string | undefined,
  auth: AuthConfig | undefined,
  problems: string[],
): AppDatabaseConfig | undefined {
  const value = env.MANYFORGE_APP_DATABASE_ADDRESS;
  if (value === undefined || value === "") return undefined;
  if (!isPrivateIpv4(value)) {
    problems.push("MANYFORGE_APP_DATABASE_ADDRESS must be a private IPv4 address literal (10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16), such as 10.250.47.2");
    return undefined;
  }
  if (auth === undefined) problems.push("MANYFORGE_APP_DATABASE_ADDRESS requires ManyForge Auth (MANYFORGE_AUTH_DATABASE_URL and MANYFORGE_AUTH_KEY)");
  if (mode !== ARTIFACT_HOSTING_MODE) problems.push(`MANYFORGE_APP_DATABASE_ADDRESS is only used with MANYFORGE_MODE=${ARTIFACT_HOSTING_MODE}; remove it`);
  return Object.freeze({ address: value, port: APP_DATABASE_PORT });
}

/** Where the hosting runtime keeps its state under the data root (ADR 0012). Both stay on the data volume. */
export const BOXLITE_HOME_DIRECTORY = "boxlite";
export const SANDBOX_STATE_DIRECTORY = "sandbox-state";
export const DEFAULT_RUNTIME_MAX_REQUEST_BYTES = 10 * 1024 * 1024;
export const MIN_RUNTIME_MAX_REQUEST_BYTES = 1024;
export const MAX_RUNTIME_MAX_REQUEST_BYTES = 256 * 1024 * 1024;
export const RUNTIME_ENV_NAMES = [
  ...HOSTING_ENV_NAMES,
  "MANYFORGE_RUNTIME_JAILER",
  "MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES",
  "MANYFORGE_RUNTIME_MAX_REQUEST_BYTES",
] as const;

/**
 * The hosting runtime's settings; present exactly in `artifact-hosting` mode. The jailer cannot start inside a
 * container and its absence has to be an explicit decision, so `MANYFORGE_RUNTIME_JAILER=off` is required and nothing
 * else is accepted (jailer-on native mode is not supported by this build).
 */
export type RuntimeConfig = {
  readonly hosting: HostingConfig;
  readonly jailer: "off";
  /** Public IPv4 addresses of this host, which a container cannot see; guests must never reach them. */
  readonly excludeAddresses: readonly string[];
  /** Largest request body a dynamic app receives (the gateway's cap). */
  readonly maxRequestBytes: number;
  readonly boxliteHome: string;
  readonly sandboxStateDir: string;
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
  "MANYFORGE_HOST_LAYOUT",
  "MANYFORGE_BASE_DOMAIN",
  "MANYFORGE_PREVIEW_BASE_DOMAIN",
  "MANYFORGE_SITE_BASE_DOMAIN",
  "MANYFORGE_SITE_RESERVED_LABELS",
  "MANYFORGE_PREVIEW_SECRET",
  "MANYFORGE_LISTEN_ADDRESS",
  "MANYFORGE_LISTEN_PORT",
  // Owned and validated by @manyforge/auth-service (`loadAuthConfig`).
  ...AUTH_ENV_NAMES,
  ...APP_DATABASE_ENV_NAMES,
  // Owned and validated by @manyforge/data-service (`readDataEnabled`).
  ...DATA_ENV_NAMES,
  // Owned and validated here (`readTls`).
  ...TLS_ENV_NAMES,
  // Owned and validated here (`readRuntimeConfig`).
  ...RUNTIME_ENV_NAMES,
  // Owned and validated here (`readMcp`).
  ...MCP_ENV_NAMES,
  // Owned and validated here (`readBlobStore`).
  ...BLOB_ENV_NAMES,
  // Owned and validated here (`readSecretsKey`).
  ...SECRETS_ENV_NAMES,
  // Owned and validated by `readDomains` (domains/config.ts).
  ...DOMAIN_ENV_NAMES,
]);

const ACME_EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** Characters allowed in the Caddy storage path, so it can never break out of its quoted string. */
const SAFE_STORAGE_PATH = /^\/[A-Za-z0-9._/-]{1,200}$/;

function readTls(
  env: Readonly<Record<string, string | undefined>>,
  problems: string[],
): TlsConfig | undefined {
  const set = TLS_ENV_NAMES.filter((name) => env[name] !== undefined && env[name] !== "");
  if (set.length === 0) return undefined;
  const before = problems.length;
  const port = (name: (typeof TLS_ENV_NAMES)[number], fallback?: number): number | undefined => {
    const text = env[name];
    if (text === undefined || text === "") {
      if (fallback === undefined) problems.push(`${name} is required`);
      return fallback;
    }
    const value = /^[0-9]{1,5}$/.test(text) ? Number(text) : NaN;
    if (!(value >= 1 && value <= 65535)) {
      problems.push(`${name} must be an integer from 1 to 65535`);
      return undefined;
    }
    return value;
  };
  if (env.MANYFORGE_TLS_ASK_PORT === undefined || env.MANYFORGE_TLS_ASK_PORT === "") {
    problems.push("MANYFORGE_TLS_ASK_PORT is required when any MANYFORGE_TLS_* setting is used");
  }
  const askPort = env.MANYFORGE_TLS_ASK_PORT === undefined || env.MANYFORGE_TLS_ASK_PORT === "" ? undefined : port("MANYFORGE_TLS_ASK_PORT");
  const httpPort = port("MANYFORGE_TLS_HTTP_PORT", 80);
  const httpsPort = port("MANYFORGE_TLS_HTTPS_PORT", 443);

  const caText = env.MANYFORGE_TLS_CA === undefined || env.MANYFORGE_TLS_CA === "" ? "letsencrypt" : env.MANYFORGE_TLS_CA;
  const ca = (TLS_CAS as readonly string[]).includes(caText) ? (caText as TlsCa) : undefined;
  if (ca === undefined) problems.push(`MANYFORGE_TLS_CA must be one of: ${TLS_CAS.join(", ")}`);

  let acmeEmail: string | undefined;
  const emailText = env.MANYFORGE_TLS_ACME_EMAIL;
  if (emailText !== undefined && emailText !== "") {
    if (!ACME_EMAIL.test(emailText)) problems.push("MANYFORGE_TLS_ACME_EMAIL must be a plain email address");
    else acmeEmail = emailText;
  } else if (ca !== undefined && ca !== "internal") {
    problems.push("MANYFORGE_TLS_ACME_EMAIL is required for the Let's Encrypt CAs");
  }

  let caddyStorage: string | undefined;
  const storageText = env.MANYFORGE_TLS_CADDY_STORAGE;
  if (storageText !== undefined && storageText !== "") {
    if (!SAFE_STORAGE_PATH.test(storageText) || resolve(storageText) !== storageText) {
      problems.push("MANYFORGE_TLS_CADDY_STORAGE must be a normalized absolute path of [A-Za-z0-9._/-]");
    } else caddyStorage = storageText;
  }

  if (httpPort !== undefined && httpsPort !== undefined && httpPort === httpsPort) {
    problems.push("MANYFORGE_TLS_HTTP_PORT and MANYFORGE_TLS_HTTPS_PORT must differ");
  }
  if (problems.length > before || askPort === undefined || httpPort === undefined || httpsPort === undefined || ca === undefined) {
    return undefined;
  }
  return {
    askPort,
    ca,
    httpPort,
    httpsPort,
    ...(acmeEmail !== undefined ? { acmeEmail } : {}),
    ...(caddyStorage !== undefined ? { caddyStorage } : {}),
  };
}


const MAX_PROXIES = 64;
const MAX_SITE_RESERVED_LABELS = 200;

/** `MANYFORGE_SITE_RESERVED_LABELS` (empty = unset): comma-separated host labels, trimmed and lowercased; each one a valid DNS label. */
function readSiteReservedLabels(env: Readonly<Record<string, string | undefined>>, problems: string[]): readonly string[] {
  const text = env.MANYFORGE_SITE_RESERVED_LABELS;
  if (text === undefined || text === "") return Object.freeze([]);
  const items = text.split(",").map((item) => item.trim().toLowerCase());
  if (items.length > MAX_SITE_RESERVED_LABELS || items.some((item) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(item))) {
    problems.push(`MANYFORGE_SITE_RESERVED_LABELS must be a comma-separated list of 1-${MAX_SITE_RESERVED_LABELS} DNS labels (letters, digits and hyphens)`);
    return Object.freeze([]);
  }
  return Object.freeze([...new Set(items)]);
}
const MAX_ALLOWED_ORIGINS = 16;

/** Same rule and message as the auth config, so the two never disagree and duplicate problems collapse. */
function readTrustedProxies(env: Readonly<Record<string, string | undefined>>, problems: string[]): readonly string[] {
  const text = env.MANYFORGE_TRUSTED_PROXIES;
  if (text === undefined || text === "") return Object.freeze([]); // empty means unset, as in the auth config
  const items = text.split(",").map((item) => item.trim());
  if (items.some((item) => item === "" || isIP(item) === 0) || items.length > MAX_PROXIES) {
    const message = `MANYFORGE_TRUSTED_PROXIES must be a comma-separated list of 1-${MAX_PROXIES} IPv4 or IPv6 literals`;
    if (!problems.includes(message)) problems.push(message);
    return Object.freeze([]);
  }
  return Object.freeze([...new Set(items)]);
}

function isLoopbackOriginHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.[0-9]{1,3}){3}$/.test(hostname);
}

/** Parses the remote MCP settings. Values are never echoed in problems. */
function readMcp(env: Readonly<Record<string, string | undefined>>, problems: string[]): McpConfig | undefined {
  // An empty value means unset for both (Coolify passes a blank variable as ""), so remote MCP and the dashboard are simply off.
  const password = env.MANYFORGE_OPERATOR_PASSWORD;
  const givenHash = env.MANYFORGE_OPERATOR_PASSWORD_HASH;
  const originsText = env.MANYFORGE_MCP_ALLOWED_ORIGINS;
  const passwordSet = password !== undefined && password !== "";
  const givenHashSet = givenHash !== undefined && givenHash !== "";
  const hashSet = passwordSet || givenHashSet;
  const originsSet = originsText !== undefined && originsText !== "";
  let valid = hashSet;
  let hash: string | undefined = givenHashSet ? givenHash : undefined;
  if (passwordSet && givenHashSet) {
    valid = false;
    problems.push("MANYFORGE_OPERATOR_PASSWORD and MANYFORGE_OPERATOR_PASSWORD_HASH are mutually exclusive; set only one");
  } else if (passwordSet) {
    // The plaintext is hashed once here and goes no further: only the hash is kept. Problems never echo the value.
    try {
      hash = hashOperatorPasswordSync(password);
    } catch {
      valid = false;
      problems.push(
        `MANYFORGE_OPERATOR_PASSWORD must be ${OPERATOR_PASSWORD_MIN_LENGTH} to ${OPERATOR_PASSWORD_MAX_LENGTH} characters (leave it empty to disable remote MCP and the dashboard)`,
      );
    }
  } else if (givenHashSet && !isAcceptableOperatorPasswordHash(givenHash)) {
    valid = false;
    problems.push(
      "MANYFORGE_OPERATOR_PASSWORD_HASH must be an argon2id PHC string ($argon2id$v=19$m=<memory KiB>,t=<iterations>,p=<lanes>$<salt>$<hash>) with m >= 19456 and t >= 2; create one with `hash-password`",
    );
  }
  const origins: string[] = [];
  if (originsSet) {
    if (!hashSet) problems.push("MANYFORGE_MCP_ALLOWED_ORIGINS requires MANYFORGE_OPERATOR_PASSWORD or MANYFORGE_OPERATOR_PASSWORD_HASH");
    const items = originsText.split(",").map((item) => item.trim());
    let bad = items.length > MAX_ALLOWED_ORIGINS;
    for (const item of items) {
      let origin: URL | undefined;
      try {
        origin = new URL(item);
      } catch {
        origin = undefined;
      }
      const secure = origin?.protocol === "https:" || (origin?.protocol === "http:" && isLoopbackOriginHost(origin.hostname));
      if (origin === undefined || !secure || origin.origin !== item) bad = true;
      else if (!origins.includes(item)) origins.push(item);
    }
    if (bad) {
      problems.push(
        `MANYFORGE_MCP_ALLOWED_ORIGINS must be a comma-separated list of 1-${MAX_ALLOWED_ORIGINS} exact origins (https://host[:port], or http:// for loopback; no path)`,
      );
    }
  }
  const staticText = env.MANYFORGE_MCP_ALLOW_STATIC_TOKENS;
  let allowStaticTokens = false;
  if (staticText !== undefined && staticText !== "") {
    if (staticText !== "1") problems.push('MANYFORGE_MCP_ALLOW_STATIC_TOKENS must be exactly "1" to accept static API tokens at /mcp (leave it unset to refuse them)');
    else if (!hashSet) problems.push("MANYFORGE_MCP_ALLOW_STATIC_TOKENS requires MANYFORGE_OPERATOR_PASSWORD or MANYFORGE_OPERATOR_PASSWORD_HASH");
    else allowStaticTokens = true;
  }
  if (!valid || !hashSet || hash === undefined) return undefined;
  const config = { allowedOrigins: Object.freeze(origins), allowStaticTokens } as { allowedOrigins: readonly string[]; allowStaticTokens: boolean };
  Object.defineProperty(config, "operatorPasswordHash", { value: hash, enumerable: false });
  return Object.freeze(config) as McpConfig;
}


const S3_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const S3_REGION = /^[a-z0-9-]{1,32}$/;
const S3_ACCESS_KEY_ID = /^[A-Za-z0-9_.-]{8,128}$/;
const S3_SECRET = /^[\x21-\x7e]{8,256}$/;

/**
 * Parses the artifact blob store settings. Values are never echoed in problems, and a secret is
 * never validated by quoting it back.
 */
/**
 * Required in `artifact-hosting` mode, where tenant workloads receive environment values; refused in every other
 * mode, where nothing would use it and a key that does nothing is a key someone forgets to rotate. Messages name
 * the variable, never its value.
 */
function readSecretsKey(
  env: Readonly<Record<string, string | undefined>>,
  mode: string | undefined,
  problems: string[],
): SecretsKeyConfig | undefined {
  const value = env.MANYFORGE_SECRETS_KEY;
  const present = value !== undefined && value !== "";
  if (mode !== ARTIFACT_HOSTING_MODE) {
    if (present && (mode === STATIC_MODE || mode === DISABLED_MODE)) {
      problems.push(`MANYFORGE_SECRETS_KEY is only used with MANYFORGE_MODE=${ARTIFACT_HOSTING_MODE}; remove it`);
    }
    return undefined;
  }
  if (!present) {
    problems.push(`MANYFORGE_SECRETS_KEY is required with MANYFORGE_MODE=${ARTIFACT_HOSTING_MODE}`);
    return undefined;
  }
  const key = parseHexKey(value);
  if (key === undefined) {
    problems.push(`MANYFORGE_SECRETS_KEY must be hex-encoded, at least ${MIN_KEY_BYTES} bytes (${MIN_KEY_BYTES * 2} hex characters)`);
    return undefined;
  }
  return new SecretsKeySettings(key);
}

/**
 * Reads and validates the hosting runtime's settings from `env`. Used by `loadConfig` in `artifact-hosting` mode and by
 * `manyforge runtime prepare`. Problems name variables and never echo a value.
 */
export function readRuntimeConfig(env: Readonly<Record<string, string | undefined>>, dataRoot: string): RuntimeConfig {
  const problems: string[] = [];
  const isSet = (name: string) => env[name] !== undefined && env[name] !== "";
  let hosting: HostingConfig | undefined;
  try {
    hosting = readHostingConfig(env, dataRoot);
  } catch (error) {
    if (!(error instanceof HostingConfigError)) throw error;
    problems.push(...error.problems);
  }

  if (!isSet("MANYFORGE_RUNTIME_JAILER")) {
    problems.push('MANYFORGE_RUNTIME_JAILER is required and must be "off" (the jailer cannot start inside a container; say so explicitly)');
  } else if (env.MANYFORGE_RUNTIME_JAILER !== "off") {
    problems.push('MANYFORGE_RUNTIME_JAILER must be exactly "off" (jailer-on mode is not supported by this build)');
  }

  const excludeAddresses: string[] = [];
  if (!isSet("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES")) {
    problems.push("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES is required: the public IPv4 addresses of this host, comma-separated (a container cannot see them, and guests must never reach them)");
  } else {
    const parts = (env.MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES as string).split(",").map((part) => part.trim());
    if (parts.length > 16 || parts.some((part) => isIP(part) !== 4)) {
      problems.push("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES must be 1 to 16 IPv4 address literals, comma-separated");
    } else {
      for (const part of parts) {
        const canonical = canonicalIp(part);
        if (canonical !== undefined && !excludeAddresses.includes(canonical)) excludeAddresses.push(canonical);
      }
    }
  }

  let maxRequestBytes = DEFAULT_RUNTIME_MAX_REQUEST_BYTES;
  if (isSet("MANYFORGE_RUNTIME_MAX_REQUEST_BYTES")) {
    const text = env.MANYFORGE_RUNTIME_MAX_REQUEST_BYTES as string;
    const value = /^[0-9]{1,12}$/.test(text) ? Number(text) : NaN;
    if (!(value >= MIN_RUNTIME_MAX_REQUEST_BYTES && value <= MAX_RUNTIME_MAX_REQUEST_BYTES)) {
      problems.push(`MANYFORGE_RUNTIME_MAX_REQUEST_BYTES must be an integer from ${MIN_RUNTIME_MAX_REQUEST_BYTES} to ${MAX_RUNTIME_MAX_REQUEST_BYTES}`);
    } else maxRequestBytes = value;
  }

  if (problems.length > 0 || hosting === undefined) throw new ConfigError(problems);
  return {
    hosting,
    jailer: "off",
    excludeAddresses,
    maxRequestBytes,
    boxliteHome: join(dataRoot, BOXLITE_HOME_DIRECTORY),
    sandboxStateDir: join(dataRoot, SANDBOX_STATE_DIRECTORY),
  };
}

/** `MANYFORGE_RUNTIME_*` is meaningful only in `artifact-hosting` mode; elsewhere it is refused, like the secrets key. */
function readRuntime(
  env: Readonly<Record<string, string | undefined>>,
  mode: string | undefined,
  dataRoot: string | undefined,
  problems: string[],
): RuntimeConfig | undefined {
  if (mode !== ARTIFACT_HOSTING_MODE) {
    if (mode === STATIC_MODE || mode === DISABLED_MODE) {
      for (const name of RUNTIME_ENV_NAMES) {
        if (env[name] !== undefined && env[name] !== "") problems.push(`${name} is only used with MANYFORGE_MODE=${ARTIFACT_HOSTING_MODE}; remove it`);
      }
    }
    return undefined;
  }
  if (dataRoot === undefined) return undefined; // already a problem
  try {
    return readRuntimeConfig(env, dataRoot);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const problem of error.problems) if (!problems.includes(problem)) problems.push(problem);
    return undefined;
  }
}

function readBlobStore(env: Readonly<Record<string, string | undefined>>, problems: string[]): S3BlobStoreConfig | undefined {
  const isSet = (name: string) => env[name] !== undefined && env[name] !== "";
  const kindText = isSet("MANYFORGE_BLOB_STORE") ? env.MANYFORGE_BLOB_STORE : "fs";
  if (kindText !== "fs" && kindText !== "s3") {
    problems.push('MANYFORGE_BLOB_STORE must be "fs" (the default) or "s3"');
    return undefined;
  }
  if (kindText === "fs") {
    for (const name of S3_ENV_NAMES) {
      if (isSet(name)) problems.push(`${name} requires MANYFORGE_BLOB_STORE=s3`);
    }
    return undefined;
  }
  const before = problems.length;
  const need = (name: string): string | undefined => {
    if (isSet(name)) return env[name];
    problems.push(`${name} is required when MANYFORGE_BLOB_STORE=s3`);
    return undefined;
  };

  let endpoint: string | undefined;
  const endpointText = need("MANYFORGE_S3_ENDPOINT");
  if (endpointText !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(endpointText);
    } catch {
      url = undefined;
    }
    const secure = url?.protocol === "https:" || (url?.protocol === "http:" && isLoopbackOriginHost(url.hostname));
    // `origin` drops credentials, path, query and fragment; requiring equality refuses all of them, so a
    // secret pasted into the URL is refused rather than kept.
    if (url === undefined || !secure || (endpointText !== url.origin && endpointText !== `${url.origin}/`)) {
      problems.push("MANYFORGE_S3_ENDPOINT must be an origin such as https://<account>.r2.cloudflarestorage.com (https; http only for loopback; no credentials or path)");
    } else endpoint = url.origin;
  }

  const bucketText = need("MANYFORGE_S3_BUCKET");
  let bucket: string | undefined;
  if (bucketText !== undefined) {
    if (!S3_BUCKET.test(bucketText) || bucketText.includes("..")) {
      problems.push("MANYFORGE_S3_BUCKET must be a bucket name (3-63 characters of a-z, 0-9, \".\" and \"-\")");
    } else bucket = bucketText;
  }

  let region = "auto";
  if (isSet("MANYFORGE_S3_REGION")) {
    if (!S3_REGION.test(env.MANYFORGE_S3_REGION as string)) problems.push('MANYFORGE_S3_REGION must be a region name such as "auto" (a-z, 0-9, "-")');
    else region = env.MANYFORGE_S3_REGION as string;
  }

  const keyText = need("MANYFORGE_S3_ACCESS_KEY_ID");
  let accessKeyId: string | undefined;
  if (keyText !== undefined) {
    if (!S3_ACCESS_KEY_ID.test(keyText)) problems.push("MANYFORGE_S3_ACCESS_KEY_ID is not a valid access key id (8-128 characters of A-Z, a-z, 0-9, \"_\", \".\", \"-\")");
    else accessKeyId = keyText;
  }
  const secretText = need("MANYFORGE_S3_SECRET_ACCESS_KEY");
  let secretAccessKey: string | undefined;
  if (secretText !== undefined) {
    if (!S3_SECRET.test(secretText)) problems.push("MANYFORGE_S3_SECRET_ACCESS_KEY is not a valid secret access key (8-256 printable characters, no spaces)");
    else secretAccessKey = secretText;
  }

  let cacheBytes = DEFAULT_BLOB_CACHE_BYTES;
  if (isSet("MANYFORGE_BLOB_CACHE_BYTES")) {
    const text = env.MANYFORGE_BLOB_CACHE_BYTES as string;
    const value = /^[0-9]{1,15}$/.test(text) ? Number(text) : NaN;
    if (!(value >= MIN_BLOB_CACHE_BYTES && value <= MAX_BLOB_CACHE_BYTES)) {
      problems.push(
        `MANYFORGE_BLOB_CACHE_BYTES must be an integer number of bytes from ${MIN_BLOB_CACHE_BYTES} (the largest file) to ${MAX_BLOB_CACHE_BYTES}`,
      );
    } else cacheBytes = value;
  }

  if (
    problems.length > before ||
    endpoint === undefined ||
    bucket === undefined ||
    accessKeyId === undefined ||
    secretAccessKey === undefined
  ) {
    return undefined;
  }
  return new S3BlobStoreSettings({ endpoint, bucket, region, cacheBytes, accessKeyId, secretAccessKey });
}

/**
 * What `migrate-blobs` needs and nothing more: the data root and the S3 settings (validated exactly like
 * the server's, `MANYFORGE_BLOB_STORE` being implied). It does not require the host names or the preview
 * secret, so a one-off container can run it with a short env file. Values are never echoed.
 */
export function loadBlobMigrationConfig(env: Readonly<Record<string, string | undefined>>): {
  readonly dataRoot: string;
  readonly blobStore: S3BlobStoreConfig;
} {
  const problems: string[] = [];
  const dataRoot = env.MANYFORGE_DATA_ROOT;
  if (dataRoot === undefined || dataRoot === "") problems.push("MANYFORGE_DATA_ROOT is required");
  else if (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot) problems.push("MANYFORGE_DATA_ROOT must be a normalized absolute path");
  if (env.MANYFORGE_BLOB_STORE === "fs") problems.push('MANYFORGE_BLOB_STORE is "fs"; migrate-blobs copies to the bucket and needs "s3" or the variable unset');
  const blobStore = readBlobStore({ ...env, MANYFORGE_BLOB_STORE: "s3" }, problems);
  if (problems.length > 0 || dataRoot === undefined || blobStore === undefined) throw new ConfigError(problems);
  return { dataRoot, blobStore };
}

/**
 * `loadConfig` over `process.env` (or the given object), then removes `MANYFORGE_OPERATOR_PASSWORD` from it, success
 * or failure: the plaintext has been hashed by then, and nothing this process spawns may inherit it.
 */
export function loadProcessConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  try {
    return loadConfig(env);
  } finally {
    delete env.MANYFORGE_OPERATOR_PASSWORD;
  }
}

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
  if (mode !== undefined && mode !== STATIC_MODE && mode !== DISABLED_MODE && mode !== ARTIFACT_HOSTING_MODE) {
    problems.push(
      `MANYFORGE_MODE must be exactly "${STATIC_MODE}" (explicit opt-in, ADR 0007), "${ARTIFACT_HOSTING_MODE}" (ADR 0012) or "${DISABLED_MODE}"`,
    );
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
  const isSet = (name: string) => env[name] !== undefined && env[name] !== "";
  let hostLayout: HostLayout | undefined = "nested";
  if (isSet("MANYFORGE_HOST_LAYOUT")) {
    const text = env.MANYFORGE_HOST_LAYOUT;
    if (text === "nested" || text === "flat") hostLayout = text;
    else {
      hostLayout = undefined;
      problems.push('MANYFORGE_HOST_LAYOUT must be "nested" or "flat"');
    }
  }

  const managementHost = domain("MANYFORGE_MANAGEMENT_HOST");
  let previewBaseDomain: string | undefined;
  let siteBaseDomain: string | undefined;
  if (hostLayout === "flat") {
    // One shared base domain: previews, sites and management are each a single label under it.
    for (const name of ["MANYFORGE_PREVIEW_BASE_DOMAIN", "MANYFORGE_SITE_BASE_DOMAIN"]) {
      if (isSet(name)) problems.push(`${name} must not be set when MANYFORGE_HOST_LAYOUT is "flat" (use MANYFORGE_BASE_DOMAIN)`);
    }
    previewBaseDomain = siteBaseDomain = domain("MANYFORGE_BASE_DOMAIN");
    if (managementHost !== undefined && siteBaseDomain !== undefined) {
      try {
        assertFlatLayout(managementHost, siteBaseDomain);
      } catch (error) {
        problems.push(`management host is not valid for the flat host layout: ${(error as Error).message}`);
      }
    }
  } else if (hostLayout === "nested") {
    if (isSet("MANYFORGE_BASE_DOMAIN")) {
      problems.push('MANYFORGE_BASE_DOMAIN must not be set unless MANYFORGE_HOST_LAYOUT is "flat"');
    }
    previewBaseDomain = domain("MANYFORGE_PREVIEW_BASE_DOMAIN");
    siteBaseDomain = domain("MANYFORGE_SITE_BASE_DOMAIN");
  }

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

  // The nested overlap guards stay exactly as they were; the flat layout has its own guard above.
  if (hostLayout === "nested" && managementHost !== undefined && previewBaseDomain !== undefined) {
    try {
      assertManagementHostSeparate(managementHost, previewBaseDomain);
    } catch (error) {
      problems.push(`management host and preview base domain overlap: ${(error as Error).message}`);
    }
  }
  if (hostLayout === "nested" && siteBaseDomain !== undefined) {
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

  const trustedProxies = readTrustedProxies(env, problems);
  const siteReservedLabels = readSiteReservedLabels(env, problems);
  const mcp = readMcp(env, problems);

  const data = readDataEnabled(env);
  for (const problem of data.problems) problems.push(problem);
  if (data.enabled && auth === undefined) {
    problems.push(
      "MANYFORGE_DATA_ENABLED requires ManyForge Auth (MANYFORGE_AUTH_DATABASE_URL and MANYFORGE_AUTH_KEY)",
    );
  }

  const blobStore = readBlobStore(env, problems);
  const secretsKey = readSecretsKey(env, mode, problems);
  const runtime = readRuntime(env, mode, dataRoot, problems);
  const appDatabase = readAppDatabase(env, mode, auth, problems);

  const tls = readTls(env, problems);
  if (tls !== undefined) {
    // Caddy is the only client of the listener; it must not be reachable from anywhere else. Only
    // the two exact loopback literals are accepted: the kernel picks the connection's source
    // address from the route, not from the destination (a client of 127.0.0.2 or 127.5.5.5 is seen
    // as 127.0.0.1), so any other address would make the trusted proxy differ from the real peer.
    const loopback = listenAddress === "127.0.0.1" || listenAddress === "::1";
    if (!loopback) problems.push('MANYFORGE_LISTEN_ADDRESS must be exactly "127.0.0.1" or "::1" when TLS is configured');
    if (listenPort !== undefined && tls.askPort === listenPort) {
      problems.push("MANYFORGE_TLS_ASK_PORT must differ from MANYFORGE_LISTEN_PORT");
    }
    const caddyTrusted = trustedProxies.some((proxy) => canonicalIp(proxy) === listenAddress);
    if (loopback && auth !== undefined && !caddyTrusted) {
      // Caddy connects from this exact address; without trusting it, every rate limit would key on
      // it instead of the real client.
      problems.push(
        "MANYFORGE_TRUSTED_PROXIES must include the MANYFORGE_LISTEN_ADDRESS (the address Caddy connects from) when TLS and ManyForge Auth are configured",
      );
    }
    if (loopback && auth === undefined && mcp !== undefined && !caddyTrusted) {
      problems.push(
        "MANYFORGE_TRUSTED_PROXIES must include the MANYFORGE_LISTEN_ADDRESS (the address Caddy connects from) when TLS and the remote MCP operator password are configured",
      );
    }
  }

  const domains = readDomains(
    env,
    { siteBaseDomain, managementHost, tlsConfigured: tls !== undefined },
    problems,
  );

  if (
    problems.length > 0 ||
    hostLayout === undefined ||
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
    hostLayout,
    managementHost,
    previewBaseDomain,
    siteBaseDomain,
    siteReservedLabels,
    previewSecret,
    listenAddress,
    listenPort,
    ...(auth !== undefined ? { auth } : {}),
    trustedProxies,
    ...(mcp !== undefined ? { mcp } : {}),
    ...(data.enabled ? { dataEnabled: true as const } : {}),
    ...(appDatabase !== undefined ? { appDatabase } : {}),
    ...(tls !== undefined ? { tls } : {}),
    ...(blobStore !== undefined ? { blobStore } : {}),
    ...(secretsKey !== undefined ? { secretsKey } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(domains !== undefined ? { domains } : {}),
  };
}
