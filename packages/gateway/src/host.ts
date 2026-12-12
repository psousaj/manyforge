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

// Canonical project ids are `prj_<lowercase uuid>` (what `DeploymentStore.createProject` issues).
// `_` is not valid in a DNS label, so the public site label swaps it for `-`. The swap is
// reversible only for this exact shape, so the mapping is one-to-one and nothing else is served.
const PROJECT_ID_CANONICAL = /^prj_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const SITE_LABEL = /^prj-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * The public DNS label of a project's production site, or `undefined` when the project id is
 * not in the canonical `prj_<uuid>` form and therefore cannot be served publicly.
 */
export function projectSiteLabel(projectId: string): string | undefined {
  const match = typeof projectId === "string" ? PROJECT_ID_CANONICAL.exec(projectId) : null;
  return match ? `prj-${match[1]}` : undefined;
}

function stripPort(authority: string): string | undefined {
  if (typeof authority !== "string" || authority.length === 0 || authority.length > 300) return undefined;
  let host = authority.toLowerCase();
  const port = PORT_SUFFIX.exec(host);
  if (port) {
    if (Number(port[1]) > 65535) return undefined;
    host = host.slice(0, port.index);
  }
  return host;
}

/**
 * Extracts the project id from a request authority of the form `<projectSiteLabel>.<siteBaseDomain>`
 * (inverse of `projectSiteLabel`). Case-insensitive; the port is stripped. Anything else (extra
 * labels, other domains, userinfo, trailing dot, non-canonical labels) is `undefined`.
 * `siteBaseDomain` must already be normalized.
 */
export function parseSiteHost(authority: string, siteBaseDomain: string): string | undefined {
  const host = stripPort(authority);
  if (host === undefined) return undefined;
  const suffix = `.${siteBaseDomain}`;
  if (!host.endsWith(suffix)) return undefined;
  const match = SITE_LABEL.exec(host.slice(0, host.length - suffix.length));
  return match ? `prj_${match[1]}` : undefined;
}

function domainsOverlap(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * Fails at construction if production sites could share a cookie or origin scope with previews
 * or the management interface. All domains are validated; `siteBaseDomain` must already be
 * normalized. Both `others` fields are optional.
 *
 * - `previewBaseDomain` is the preview gateway's base domain (previews live under
 *   `preview.<previewBaseDomain>`). The site base domain must not equal it, be an ancestor of it,
 *   or be a descendant of it. A descendant includes the sibling `sites.<previewBaseDomain>` and
 *   anything else under it, so sites never share the preview base domain's registrable scope.
 * - `managementHost` must not equal the site base domain, sit under it, or be an ancestor of it.
 */
export function assertSiteDomainSeparate(
  siteBaseDomain: string,
  others: { readonly previewBaseDomain?: string; readonly managementHost?: string },
): void {
  if (others.previewBaseDomain !== undefined) {
    // Equal, ancestor (`previewBaseDomain` ends with `.site`) or descendant (`site` ends with
    // `.previewBaseDomain`, which also covers `preview.<previewBaseDomain>` and its children).
    if (domainsOverlap(siteBaseDomain, normalizeBaseDomain(others.previewBaseDomain))) {
      throw new TypeError(
        "siteBaseDomain must not equal, sit under, or be an ancestor of previewBaseDomain",
      );
    }
  }
  if (others.managementHost !== undefined) {
    if (domainsOverlap(siteBaseDomain, normalizeBaseDomain(others.managementHost))) {
      throw new TypeError("siteBaseDomain must not equal, sit under, or be an ancestor of managementHost");
    }
  }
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
