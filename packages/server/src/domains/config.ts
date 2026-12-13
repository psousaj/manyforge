/**
 * Settings of custom domains (issue #15, ADR 0013). Absent means the feature is off and the domain routes answer
 * `503 domains_unavailable`. Like the S3 credentials, the Cloudflare API token lives in a private field behind a prototype
 * getter: `JSON.stringify`, `Object.keys`, spreading and Bun's `inspect` of the configuration cannot show it, and no
 * problem message ever repeats a value.
 */
import { normalizeBaseDomain } from "@manyforge/gateway";

export const DOMAIN_PROVIDER_NAMES = ["cloudflare", "caddy"] as const;
export type DomainProviderSetting = (typeof DOMAIN_PROVIDER_NAMES)[number];

export const DOMAIN_ENV_NAMES = [
  "MANYFORGE_DOMAIN_PROVIDER",
  "MANYFORGE_DOMAIN_CNAME_TARGET",
  "MANYFORGE_CF_API_TOKEN",
  "MANYFORGE_CF_ZONE_ID",
  "MANYFORGE_CF_ZONE_NAME",
] as const;
const CF_ENV_NAMES = ["MANYFORGE_CF_API_TOKEN", "MANYFORGE_CF_ZONE_ID", "MANYFORGE_CF_ZONE_NAME"] as const;

export type CloudflareConfig = {
  /** 32 hexadecimal characters. */
  readonly zoneId: string;
  /** The zone's own name, when known: it is never accepted as a customer domain. */
  readonly zoneName?: string;
  readonly apiToken: string;
};

class CloudflareSettings implements CloudflareConfig {
  readonly zoneId: string;
  readonly zoneName?: string;
  readonly #apiToken: string;
  constructor(values: CloudflareConfig) {
    this.zoneId = values.zoneId;
    if (values.zoneName !== undefined) this.zoneName = values.zoneName;
    this.#apiToken = values.apiToken;
    Object.freeze(this);
  }
  get apiToken(): string {
    return this.#apiToken;
  }
}

export type DomainsConfig = {
  readonly provider: DomainProviderSetting;
  /** What the customer's CNAME points to; under the site base domain. */
  readonly cnameTarget: string;
  /** Present exactly for `provider === "cloudflare"`. */
  readonly cloudflare?: CloudflareConfig;
};

const API_TOKEN = /^[A-Za-z0-9_-]{20,128}$/;
const ZONE_ID = /^[0-9a-f]{32}$/;

type ReadOptions = {
  readonly siteBaseDomain: string | undefined;
  readonly managementHost: string | undefined;
  /** Caddy provider: the on-demand certificate machinery must exist. */
  readonly tlsConfigured: boolean;
};

/** Parses the domain settings; every problem names a variable and never a value. */
export function readDomains(env: Record<string, string | undefined>, options: ReadOptions, problems: string[]): DomainsConfig | undefined {
  const isSet = (name: string) => env[name] !== undefined && env[name] !== "";
  const provider = env.MANYFORGE_DOMAIN_PROVIDER;
  if (provider === undefined || provider === "") {
    for (const name of DOMAIN_ENV_NAMES) {
      if (name !== "MANYFORGE_DOMAIN_PROVIDER" && isSet(name)) problems.push(`${name} requires MANYFORGE_DOMAIN_PROVIDER`);
    }
    return undefined;
  }
  const before = problems.length;
  if (!(DOMAIN_PROVIDER_NAMES as readonly string[]).includes(provider)) {
    problems.push(`MANYFORGE_DOMAIN_PROVIDER must be one of: ${DOMAIN_PROVIDER_NAMES.join(", ")}`);
    return undefined;
  }

  let cnameTarget: string | undefined;
  if (!isSet("MANYFORGE_DOMAIN_CNAME_TARGET")) {
    problems.push("MANYFORGE_DOMAIN_CNAME_TARGET is required when MANYFORGE_DOMAIN_PROVIDER is set");
  } else {
    try {
      const target = normalizeBaseDomain(env.MANYFORGE_DOMAIN_CNAME_TARGET as string);
      const base = options.siteBaseDomain;
      if (base !== undefined && target !== base && !target.endsWith(`.${base}`)) {
        problems.push("MANYFORGE_DOMAIN_CNAME_TARGET must be the site base domain or a name under it");
      } else if (options.managementHost !== undefined && target === options.managementHost.toLowerCase()) {
        problems.push("MANYFORGE_DOMAIN_CNAME_TARGET must not be the management host");
      } else {
        cnameTarget = target;
      }
    } catch {
      problems.push("MANYFORGE_DOMAIN_CNAME_TARGET must be a host name without scheme, port or trailing dot");
    }
  }

  let cloudflare: CloudflareConfig | undefined;
  if (provider === "cloudflare") {
    const need = (name: string): string | undefined => {
      if (isSet(name)) return env[name];
      problems.push(`${name} is required when MANYFORGE_DOMAIN_PROVIDER=cloudflare`);
      return undefined;
    };
    const token = need("MANYFORGE_CF_API_TOKEN");
    const zone = need("MANYFORGE_CF_ZONE_ID");
    let apiToken: string | undefined;
    if (token !== undefined) {
      if (!API_TOKEN.test(token)) problems.push("MANYFORGE_CF_API_TOKEN is not a valid Cloudflare API token (20-128 characters of A-Z, a-z, 0-9, \"_\", \"-\")");
      else apiToken = token;
    }
    let zoneId: string | undefined;
    if (zone !== undefined) {
      if (!ZONE_ID.test(zone)) problems.push("MANYFORGE_CF_ZONE_ID must be 32 lowercase hexadecimal characters");
      else zoneId = zone;
    }
    let zoneName: string | undefined;
    if (isSet("MANYFORGE_CF_ZONE_NAME")) {
      try {
        zoneName = normalizeBaseDomain(env.MANYFORGE_CF_ZONE_NAME as string);
        if (cnameTarget !== undefined && cnameTarget !== zoneName && !cnameTarget.endsWith(`.${zoneName}`)) {
          problems.push("MANYFORGE_CF_ZONE_NAME must be the CNAME target's zone: an ancestor of MANYFORGE_DOMAIN_CNAME_TARGET");
          zoneName = undefined;
        }
      } catch {
        problems.push("MANYFORGE_CF_ZONE_NAME must be a host name without scheme, port or trailing dot");
      }
    }
    if (apiToken !== undefined && zoneId !== undefined) {
      cloudflare = new CloudflareSettings({ zoneId, apiToken, ...(zoneName !== undefined ? { zoneName } : {}) });
    }
  } else {
    for (const name of CF_ENV_NAMES) {
      if (isSet(name)) problems.push(`${name} must not be set when MANYFORGE_DOMAIN_PROVIDER is "caddy"`);
    }
    if (!options.tlsConfigured) {
      problems.push('MANYFORGE_DOMAIN_PROVIDER="caddy" requires the MANYFORGE_TLS_* settings (ManyForge\'s own Caddy issues the certificates)');
    }
  }

  if (problems.length > before || cnameTarget === undefined) return undefined;
  if (provider === "cloudflare") {
    if (cloudflare === undefined) return undefined;
    return Object.freeze({ provider, cnameTarget, cloudflare });
  }
  return Object.freeze({ provider: "caddy" as const, cnameTarget });
}

/**
 * The names a customer can never claim: the platform's own base domains, management host and CNAME target (equal, under or
 * an ancestor of any of them), and the Cloudflare zone's name. Ancestors make `com.br`-style suffixes unclaimable too.
 */
export function reservedHostnames(config: {
  readonly managementHost: string;
  readonly previewBaseDomain: string;
  readonly siteBaseDomain: string;
  readonly domains: DomainsConfig;
}): string[] {
  const names = [config.siteBaseDomain, config.previewBaseDomain, config.managementHost, config.domains.cnameTarget];
  if (config.domains.cloudflare?.zoneName !== undefined) names.push(config.domains.cloudflare.zoneName);
  return [...new Set(names.map((name) => name.toLowerCase()))];
}
