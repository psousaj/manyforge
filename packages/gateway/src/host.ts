import { SITE_SHORT_ID, isPreviewId } from "@manyforge/storage";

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
 * How hosts are laid out under the configured base domains.
 *
 * - `nested` (default): previews are `<id>.preview.<previewBase>`, sites are
 *   `<slug | s-<id> | prj-<uuid>>.<siteBase>`, and the management host lives on its own domain.
 * - `flat`: one shared base domain and every host is exactly ONE label under it, for operators
 *   whose only certificate is a single-level wildcard (`*.<base>`). Sites are one label (`<slug>`,
 *   `s-<12 characters>` or the legacy `prj-<uuid>`), previews are `pv-<id>.<base>` and management is
 *   one other label that starts with neither prefix. Site slugs may never start with `pv-`, `prj-` or
 *   `s-` nor equal the management label, so no host is ever claimed by two surfaces.
 *
 * The preview id is one of: a legacy 32-hex id, a 12-character short id, or an agent-chosen slug
 * (see `isPreviewId` in `@manyforge/storage`).
 */
export type HostLayout = "nested" | "flat";

/** Label prefix of a flat-layout preview host. */
export const FLAT_PREVIEW_PREFIX = "pv-";
/** Label prefix of a site host (both layouts; see `projectSiteLabel`). */
export const SITE_LABEL_PREFIX = "prj-";

/** The full host name of a preview, in the given layout. `baseDomain` must already be normalized. */
export function previewHostname(previewId: string, baseDomain: string, layout: HostLayout = "nested"): string {
  if (!isPreviewId(previewId)) {
    throw new TypeError("previewId must be a legacy 32-hex id, a 12-character id, or a slug");
  }
  return layout === "flat"
    ? `${FLAT_PREVIEW_PREFIX}${previewId}.${baseDomain}`
    : `${previewId}.preview.${baseDomain}`;
}

/**
 * Extracts the preview id from a request authority (`host[:port]`): `<previewId>.preview.<baseDomain>`
 * in the nested layout, `pv-<previewId>.<baseDomain>` in the flat one. Case-insensitive; the port is
 * stripped. Anything else (extra labels, other domains, userinfo, IP literals, trailing dot,
 * malformed ids) is `undefined`. `baseDomain` must already be normalized.
 */
export function parsePreviewHost(
  authority: string,
  baseDomain: string,
  layout: HostLayout = "nested",
): string | undefined {
  if (typeof authority !== "string" || authority.length === 0 || authority.length > 300) return undefined;
  let host = authority.toLowerCase();
  const port = PORT_SUFFIX.exec(host);
  if (port) {
    if (Number(port[1]) > 65535) return undefined;
    host = host.slice(0, port.index);
  }
  if (layout === "flat") {
    const suffix = `.${baseDomain}`;
    if (!host.endsWith(suffix)) return undefined;
    const label = host.slice(0, host.length - suffix.length);
    return label.startsWith(FLAT_PREVIEW_PREFIX) && isPreviewId(label.slice(FLAT_PREVIEW_PREFIX.length))
      ? label.slice(FLAT_PREVIEW_PREFIX.length)
      : undefined;
  }
  const suffix = `.preview.${baseDomain}`;
  if (!host.endsWith(suffix)) return undefined;
  const label = host.slice(0, host.length - suffix.length);
  return isPreviewId(label) ? label : undefined;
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

/**
 * The single DNS label of a request authority of the form `<label>.<siteBaseDomain>`, or `undefined` (a different domain, extra
 * labels, userinfo, trailing dot, a malformed label). It does not say whether the label belongs to a project: the legacy
 * `prj-<uuid>` shape is `parseSiteHost`, a site slug or short id is looked up (`DeploymentStore.resolveSiteLabel`).
 * Case-insensitive; the port is stripped. `siteBaseDomain` must already be normalized.
 */
export function siteHostLabel(authority: string, siteBaseDomain: string): string | undefined {
  const host = stripPort(authority);
  if (host === undefined) return undefined;
  const suffix = `.${siteBaseDomain}`;
  if (!host.endsWith(suffix)) return undefined;
  const label = host.slice(0, host.length - suffix.length);
  return DNS_LABEL.test(label) ? label : undefined;
}

/**
 * Every host label a project's site answers at, canonical first: its slug (when it has one), its short id, and the legacy
 * `prj-<uuid>` label (when the id is canonical). The canonical label is the first one.
 */
export function projectSiteLabels(
  projectId: string,
  hosts: { readonly slug: string | null; readonly shortId: string | null },
): string[] {
  const labels: string[] = [];
  if (hosts.slug !== null) labels.push(hosts.slug);
  if (hosts.shortId !== null) labels.push(hosts.shortId);
  const legacy = projectSiteLabel(projectId);
  if (legacy !== undefined) labels.push(legacy);
  return labels;
}

/** True when the names are equal or one is a subdomain of the other. Both must be normalized (lowercase, no trailing dot). */
export function domainsOverlap(a: string, b: string): boolean {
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
 * Flat layout guard: the management host must be exactly one label under the shared base domain
 * and must not look like a site (`prj-*`) or a preview (`pv-*`), so no host can ever be claimed by
 * two surfaces. The base domain itself is refused too (it is none of the three surfaces). Both
 * arguments are validated; returns the normalized management host. Unlike the nested guards this
 * does not (and cannot) keep the surfaces on separate registrable domains: they all share `baseDomain`.
 */
export function assertFlatLayout(managementHost: string, baseDomain: string): string {
  const host = normalizeBaseDomain(managementHost);
  const base = normalizeBaseDomain(baseDomain);
  const suffix = `.${base}`;
  if (!host.endsWith(suffix)) {
    throw new TypeError("managementHost must be exactly one label under the base domain");
  }
  const label = host.slice(0, host.length - suffix.length);
  if (label.includes(".")) throw new TypeError("managementHost must be exactly one label under the base domain");
  if (label.startsWith(SITE_LABEL_PREFIX) || label.startsWith(FLAT_PREVIEW_PREFIX)) {
    throw new TypeError(`managementHost label must not start with "${SITE_LABEL_PREFIX}" or "${FLAT_PREVIEW_PREFIX}"`);
  }
  // A project's site short id (`s-` and 12 characters) is a host label too; a management host of that exact shape could be claimed twice.
  if (SITE_SHORT_ID.test(label)) throw new TypeError("managementHost label must not have the shape of a site short id");
  return host;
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
