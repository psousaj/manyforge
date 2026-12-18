/**
 * Caddy's on-demand TLS `ask` endpoint (ADR 0004). Caddy calls it before it obtains a certificate
 * for a name it has not seen; a `2xx` answer allows issuance, anything else refuses. It exists so
 * that nobody can make the server request certificates for arbitrary names (rate limits, abuse of
 * the CA account): only names ManyForge itself would serve are approved.
 *
 * Approved:
 * - the management host;
 * - `prj-<uuid>.<siteBaseDomain>` for a project that exists, and `<site slug>.<siteBaseDomain>` or `<site short id>.<siteBaseDomain>`
 *   for a live project that holds that slug or short id;
 * - `<preview id>.preview.<previewBaseDomain>` for a live preview (legacy 32-hex id, 12-character id or slug);
 *   in the flat layout `pv-<preview id>.<base>`;
 * - a customer's own domain (issue #15) whose owner proved control of it (state `verifying` or `active`), and only when
 *   ManyForge's own Caddy issues the certificates (`MANYFORGE_DOMAIN_PROVIDER=caddy`). With Cloudflare for SaaS the edge holds
 *   the certificate and Caddy is never asked.
 *
 * Everything else is refused, including names with a port, a trailing dot, non-ASCII (IDN names
 * arrive from browsers as punycode and match nothing), wildcards or any other shape. Names are
 * matched case-insensitively, like the gateways do. The decision never reveals why it refused.
 *
 * The endpoint is served on its own loopback-only listener, never through the public one, and it
 * additionally requires the exact `Host` the generated Caddy configuration uses, which defeats a
 * DNS-rebinding page in a browser on the same machine.
 */
import { parsePreviewHost, parseSiteHost, siteHostLabel, type HostLayout } from "@manyforge/gateway";

export type CertificateDecision =
  | { readonly allow: true; readonly kind: "management" | "site" | "preview" | "custom" }
  | { readonly allow: false };

export type CertificateDeciderOptions = {
  readonly managementHost: string;
  /** Defaults to `nested`; `flat` approves `pv-<preview id>.<base>` instead of `<preview id>.preview.<base>`. */
  readonly hostLayout?: HostLayout;
  readonly previewBaseDomain: string;
  readonly siteBaseDomain: string;
  readonly projects: { readonly projectExists: (projectId: string) => boolean };
  /** A site slug or short id label resolves only for a live project. Without it only the legacy `prj-` host is approved. */
  readonly siteLabels?: { readonly resolveSiteLabel: (label: string) => string | undefined };
  /** `resolve` returns a value only for a live (known, unexpired, undeleted) preview. */
  readonly previews: { readonly resolve: (previewId: string) => unknown };
  /** Present only when Caddy issues customers' certificates: whether some project holds the claim on this name. */
  readonly customDomains?: { readonly claimState: (hostname: string) => "verifying" | "active" | undefined };
};

const DENY: CertificateDecision = { allow: false };
// Plain ASCII DNS name characters only: no port (`:`), no wildcard, no whitespace or control bytes.
const DNS_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

export function createCertificateDecider(options: CertificateDeciderOptions): (name: string) => CertificateDecision {
  const managementHost = options.managementHost.toLowerCase();
  return (name) => {
    if (typeof name !== "string" || name.length === 0 || name.length > 253) return DENY;
    const host = name.toLowerCase();
    if (!/^[\x21-\x7e]+$/.test(host) || !DNS_NAME.test(host) || host.includes("..")) return DENY;

    if (host === managementHost) return { allow: true, kind: "management" };

    const projectId = parseSiteHost(host, options.siteBaseDomain);
    if (projectId !== undefined) {
      return options.projects.projectExists(projectId) ? { allow: true, kind: "site" } : DENY;
    }
    const previewId = parsePreviewHost(host, options.previewBaseDomain, options.hostLayout);
    if (previewId !== undefined) {
      return options.previews.resolve(previewId) !== undefined ? { allow: true, kind: "preview" } : DENY;
    }
    // After the preview shapes (a flat `pv-` host is also one label under the base): a slug or short id of a live project.
    const siteLabel = siteHostLabel(host, options.siteBaseDomain);
    if (siteLabel !== undefined && options.siteLabels?.resolveSiteLabel(siteLabel) !== undefined) return { allow: true, kind: "site" };
    if (options.customDomains?.claimState(host) !== undefined) return { allow: true, kind: "custom" };
    return DENY;
  };
}

/** The only address the `ask` listener binds; the generated Caddy configuration dials the same one. */
export const ASK_LISTEN_ADDRESS = "127.0.0.1";
export const ASK_PATH = "/ask";

const reply = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/**
 * `GET /ask?domain=<name>` on `127.0.0.1:<port>`: 200 allows, 403 refuses. Malformed requests are
 * refused too (400/404/405), which Caddy also treats as "do not issue".
 */
export function createAskHandler(options: {
  readonly port: number;
  readonly decide: (name: string) => CertificateDecision;
}): (request: Request) => Response {
  const expectedHost = `${ASK_LISTEN_ADDRESS}:${options.port}`;
  return (request) => {
    if (request.headers.get("host")?.toLowerCase() !== expectedHost) return reply(403);
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return reply(400);
    }
    if (url.pathname !== ASK_PATH) return reply(404);
    if (request.method !== "GET") return reply(405);
    const keys = [...url.searchParams.keys()];
    if (keys.length !== 1 || keys[0] !== "domain") return reply(400);
    const domain = url.searchParams.get("domain") as string;
    return reply(options.decide(domain).allow ? 200 : 403);
  };
}
