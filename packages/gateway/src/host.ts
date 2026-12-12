const PREVIEW_ID_LABEL = /^[0-9a-f]{32}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PORT_SUFFIX = /:([0-9]{1,5})$/;

/** Validates and lowercases the configured base domain (trusted configuration). */
export function normalizeBaseDomain(baseDomain: string): string {
  if (typeof baseDomain !== "string") throw new TypeError("baseDomain must be a string");
  const lower = baseDomain.toLowerCase();
  if (lower.length > 200 || !lower.split(".").every((label) => DNS_LABEL.test(label))) {
    throw new TypeError("baseDomain must be a dot-separated list of DNS labels without scheme, port or trailing dot");
  }
  return lower;
}

/**
 * Extracts the preview id from a request authority (`host[:port]`) of the form
 * `<previewId>.preview.<baseDomain>`. Case-insensitive; the port is stripped. Anything else
 * (extra labels, other domains, userinfo, IP literals, trailing dot, malformed ids) is
 * `undefined`. `baseDomain` must already be normalized.
 */
export function parsePreviewHost(authority: string, baseDomain: string): string | undefined {
  if (typeof authority !== "string" || authority.length === 0 || authority.length > 300) return undefined;
  let host = authority.toLowerCase();
  const port = PORT_SUFFIX.exec(host);
  if (port) {
    if (Number(port[1]) > 65535) return undefined;
    host = host.slice(0, port.index);
  }
  const suffix = `.preview.${baseDomain}`;
  if (!host.endsWith(suffix)) return undefined;
  const label = host.slice(0, host.length - suffix.length);
  return PREVIEW_ID_LABEL.test(label) ? label : undefined;
}

/**
 * Fails at construction if the management host could share a cookie or origin scope with
 * previews: it must not equal the base domain, sit under it, or be an ancestor (or equal) of
 * the preview domain `preview.<baseDomain>`. `baseDomain` must already be normalized.
 */
export function assertManagementHostSeparate(managementHost: string, baseDomain: string): string {
  const host = normalizeBaseDomain(managementHost);
  const previewDomain = `preview.${baseDomain}`;
  if (
    host === baseDomain ||
    host.endsWith(`.${baseDomain}`) ||
    host === previewDomain ||
    previewDomain.endsWith(`.${host}`)
  ) {
    throw new TypeError("managementHost must not equal, sit under, or be an ancestor of the preview domain");
  }
  return host;
}
