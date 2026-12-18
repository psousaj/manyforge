/**
 * Site addresses (docs/api.md "Site hosts"). The server always builds the URLs; the dashboard only derives the address a
 * slug *would* get, for the preview under the field, from the canonical `siteUrl` the server sent: every site label (slug,
 * `s-` short id, legacy `prj-`) is the first DNS label under the same site base.
 */

/** `https://meu-judoca.sites.example/` → `{ origin: "https:", base: "sites.example" }`; `null` for anything else. */
export function siteBaseOf(siteUrl: string | null | undefined): { protocol: string; base: string; port: string } | null {
  if (!siteUrl) return null;
  let url: URL;
  try {
    url = new URL(siteUrl);
  } catch {
    return null;
  }
  const dot = url.hostname.indexOf(".");
  if (dot <= 0 || dot === url.hostname.length - 1) return null;
  return { protocol: url.protocol, base: url.hostname.slice(dot + 1), port: url.port };
}

/** The URL the site would answer at with this slug, from the canonical URL the server sent; `null` without one. */
export function slugSiteUrl(siteUrl: string | null | undefined, slug: string): string | null {
  const site = siteBaseOf(siteUrl);
  if (!site || !slug) return null;
  return `${site.protocol}//${slug}.${site.base}${site.port ? `:${site.port}` : ""}/`;
}

/** The URL the site answers at without a slug: the short-id one. */
export function shortIdSiteUrl(siteUrl: string | null | undefined, shortId: string | null): string | null {
  return shortId ? slugSiteUrl(siteUrl, shortId) : null;
}

/** Every address except the canonical one, in the server's order, without repeats. */
export function otherSiteUrls(siteUrl: string | null, siteUrls: readonly string[]): string[] {
  const seen = new Set(siteUrl ? [siteUrl] : []);
  const out: string[] = [];
  for (const url of siteUrls) {
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/** The address as people read it: no scheme, no trailing slash. */
export const displayUrl = (url: string): string => url.replace(/^https?:\/\//, "").replace(/\/$/, "");
