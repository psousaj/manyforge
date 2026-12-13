/**
 * Generates the Caddyfile that puts TLS in front of the ManyForge listener (ADR 0004).
 *
 * Shape: Caddy terminates TLS with certificates obtained on demand, only after ManyForge's loopback
 * `ask` endpoint approved the name (see `certificate-ask.ts`), then reverse-proxies to the loopback
 * listener with the original `Host`. The Bun gateways keep serving artifacts, preview tokens,
 * cookies and host routing; Caddy never reads the artifact store.
 *
 * Properties of the output, each covered by a test:
 * - the Caddy admin API is off (there is no socket and no port to reach);
 * - the upstream and the `ask` URL are loopback literals;
 * - only the management host, `*.preview.<base>` and `*.<site base>` are proxied (flat layout: the
 *   management host and `*.<base>`), anything else is an empty 404 (and no certificate would have
 *   been issued for it). With customer domains on (`customDomains`) every host that completed a TLS handshake is proxied:
 *   a certificate exists only for a name the `ask` endpoint approved, and ManyForge itself answers 404 for any host it does
 *   not serve;
 * - every interpolated value is validated first, so no input can add a directive, and the output
 *   contains no secret (the preview secret and the auth key never reach this module);
 * - no access log is configured, and Caddy's own (error) logs drop `request>uri` and `request>headers`:
 *   preview URLs carry `?mf_token=` credentials, and an error log such as a failed upstream dial
 *   would otherwise print the whole request, URI and Referer included.
 */
import { isIP } from "node:net";
import type { HostLayout } from "@manyforge/gateway";
import { ASK_LISTEN_ADDRESS, ASK_PATH } from "./certificate-ask";
import type { ServerConfig, TlsConfig } from "./config";

export const LETS_ENCRYPT_DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory";
export const LETS_ENCRYPT_STAGING_DIRECTORY = "https://acme-staging-v02.api.letsencrypt.org/directory";

/**
 * One year, host-only: no `includeSubDomains`, no `preload`. Every name Caddy serves is HTTPS-only
 * (port 80 only redirects), so pinning a host to HTTPS cannot break a working setup, and because it
 * does not cover subdomains a site or preview can never affect another origin, the management host
 * or the registrable domain. Previews are short-lived hosts; a stale entry for an expired one is
 * harmless.
 */
export const HSTS_VALUE = "max-age=31536000";

type GeneratorConfig = Pick<
  ServerConfig,
  "managementHost" | "previewBaseDomain" | "siteBaseDomain" | "listenAddress" | "listenPort"
> & {
  readonly tls: TlsConfig;
  readonly hostLayout?: HostLayout;
  /** Customer domains are on: hosts outside the managed set are proxied too (see the header comment). */
  readonly customDomains?: boolean;
  /** Same meaning as `ServerConfig.domains`; its presence turns `customDomains` on. */
  readonly domains?: unknown;
};

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function assertSafe(config: GeneratorConfig): void {
  for (const [name, value] of [
    ["managementHost", config.managementHost],
    ["previewBaseDomain", config.previewBaseDomain],
    ["siteBaseDomain", config.siteBaseDomain],
  ] as const) {
    if (typeof value !== "string" || value.length > 200 || !HOST.test(value)) throw new TypeError(`${name} is not a valid DNS name`);
  }
  if (isIP(config.listenAddress) === 0) throw new TypeError("listenAddress must be an IP literal");
  const ports = [config.listenPort, config.tls.askPort, config.tls.httpPort, config.tls.httpsPort];
  if (!ports.every((port) => Number.isInteger(port) && port >= 1 && port <= 65535)) {
    throw new TypeError("ports must be integers from 1 to 65535");
  }
  const { acmeEmail, caddyStorage } = config.tls;
  if (acmeEmail !== undefined && !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(acmeEmail)) {
    throw new TypeError("acmeEmail must be a plain email address");
  }
  if (caddyStorage !== undefined && !/^\/[A-Za-z0-9._/-]+$/.test(caddyStorage)) {
    throw new TypeError("caddyStorage must be an absolute path of [A-Za-z0-9._/-]");
  }
}

/** `host:port` as Caddy writes it; IPv6 literals are bracketed. */
const hostPort = (address: string, port: number) => (isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`);

export function generateCaddyfile(config: GeneratorConfig): string {
  assertSafe(config);
  const { tls } = config;

  const global: string[] = ["admin off"];
  if (tls.acmeEmail !== undefined) global.push(`email ${tls.acmeEmail}`);
  // The internal CA is for tests and private setups. Its root is never installed into the host's
  // trust store; clients trust `<storage>/pki/authorities/local/root.crt` explicitly.
  if (tls.ca === "internal") global.push("local_certs", "skip_install_trust");
  else global.push(`acme_ca ${tls.ca === "letsencrypt" ? LETS_ENCRYPT_DIRECTORY : LETS_ENCRYPT_STAGING_DIRECTORY}`);
  if (tls.caddyStorage !== undefined) global.push(`storage file_system "${tls.caddyStorage}"`);
  if (tls.httpPort !== 80) global.push(`http_port ${tls.httpPort}`);
  if (tls.httpsPort !== 443) global.push(`https_port ${tls.httpsPort}`);
  global.push(`on_demand_tls {\n\t\task http://${hostPort(ASK_LISTEN_ADDRESS, tls.askPort)}${ASK_PATH}\n\t}`);
  // Bound slow-header clients at the edge; no body timeout, uploads are bounded by ManyForge itself.
  // Caddy's default logger writes errors with the full request. Delete what can carry a credential.
  global.push("log {\n\t\tformat filter {\n\t\t\twrap json\n\t\t\tfields {\n\t\t\t\trequest>uri delete\n\t\t\t\trequest>headers delete\n\t\t\t}\n\t\t}\n\t}");
  global.push("servers {\n\t\ttimeouts {\n\t\t\tread_header 15s\n\t\t\tidle 2m\n\t\t}\n\t}");

  const upstream = hostPort(config.listenAddress, config.listenPort);
  // Flat layout: previews and sites are single labels under the one shared base, so one wildcard
  // covers both. ManyForge still serves only `prj-<uuid>` and `pv-<hex>` and 404s any other label.
  const managed = (
    config.hostLayout === "flat"
      ? [config.managementHost, `*.${config.siteBaseDomain}`]
      : [config.managementHost, `*.preview.${config.previewBaseDomain}`, `*.${config.siteBaseDomain}`]
  ).join(" ");

  const proxyEverything = config.customDomains === true || config.domains !== undefined;
  const proxy = `reverse_proxy ${upstream} {
			transport http {
				dial_timeout 5s
				response_header_timeout 5m
			}
		}`;
  return `# Generated by ManyForge from its own configuration. Do not edit; regenerate instead.
# Caddy terminates TLS and proxies to ${upstream}; ManyForge serves every response.
{
${global.map((line) => `\t${line}`).join("\n")}
}

http:// {
	redir https://{host}${tls.httpsPort === 443 ? "" : `:${tls.httpsPort}`}{uri} 308
}

https:// {
	tls {
		on_demand
	}
	header {
		Strict-Transport-Security "${HSTS_VALUE}"
		-Server
	}
${
    proxyEverything
      ? `	handle {
		${proxy}
	}`
      : `	@managed host ${managed}
	handle @managed {
		${proxy}
	}
	handle {
		respond 404
	}`
  }
}
`;
}

/**
 * Misconfigurations that are valid but will not work against a real CA. Printed by the server at
 * startup and by the `caddyfile` command; they never block.
 */
export function tlsWarnings(tls: Pick<TlsConfig, "ca" | "httpPort" | "httpsPort">): string[] {
  const warnings: string[] = [];
  if (tls.ca !== "internal" && (tls.httpPort !== 80 || tls.httpsPort !== 443)) {
    warnings.push(
      `Let's Encrypt validates only on ports 80 and 443 but Caddy is set to ${tls.httpPort} and ${tls.httpsPort}; ` +
        "issuance fails unless the public ports 80 and 443 are forwarded to them, and redirects and URLs ManyForge hands out carry no port",
    );
  }
  return warnings;
}
