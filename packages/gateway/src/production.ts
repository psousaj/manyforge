/**
 * Production-serving core: `{projectSiteLabel}.<siteBaseDomain>` -> the project's live release.
 *
 * Trust model and assumptions (shared serving code is in `serve.ts`):
 * - Public by design: no authentication and no cookies are read or set. Customer exposure still
 *   needs separate owner approval (ADR 0007); this handler is not a listener.
 * - The host label is the project id in its canonical `prj_<uuid>` form with `_` swapped for `-`
 *   (see `projectSiteLabel`). There is no separate slug system; a project with any other id
 *   shape is never served. The project id is therefore public, which is acceptable because it
 *   confers no access. Unknown hosts, unknown projects and projects with no release are the
 *   same empty 404.
 * - The production pointer is read from the release store on every request and never cached, so
 *   a publish or rollback is visible on the next request. Only verified descriptors are cached,
 *   keyed by digest; digests are immutable, so that cache cannot go stale across a switch.
 *   Requests already streaming a file keep the digest they started with.
 * - Only files named by the verified manifest are served; request paths are resolved against the
 *   manifest map. A hostile local writer inside the artifact store root is out of scope.
 * - `_astro/` is served `immutable` for a year. That is safe for Astro output because those
 *   names are content-hashed and a release switch changes the HTML that references them. An
 *   artifact that reuses a `_astro/` name with different bytes would be cached stale by clients.
 * - No TLS, listener or Caddy here. Range requests are not implemented.
 */
import type { ArtifactStore } from "@manyforge/artifacts";
import type { ReleaseStore } from "@manyforge/storage";
import { assertSiteDomainSeparate, normalizeBaseDomain, parseSiteHost } from "./host";
import { parseServePath, splitRequestTarget } from "./path";
import { bare, createDescriptorCache, serveArtifactPath, type ServePolicy } from "./serve";

export type ProductionGatewayOptions = {
  /** e.g. `sites.example.com`; projects are served at `<projectSiteLabel>.sites.example.com`. */
  readonly siteBaseDomain: string;
  readonly releases: Pick<ReleaseStore, "current">;
  readonly artifacts: Pick<ArtifactStore, "lookup">;
  /**
   * Host of the management interface, if the operator wants it checked: construction throws if
   * it equals the site base domain, sits under it, or is an ancestor of it.
   */
  readonly managementHost?: string;
  /**
   * Base domain of the preview gateway, if the operator wants it checked (previews live at
   * `<id>.preview.<previewBaseDomain>`): construction throws if the site base domain equals,
   * is an ancestor of, or sits anywhere under `previewBaseDomain` (so `sites.example.com` is
   * refused when `previewBaseDomain` is `example.com`).
   */
  readonly previewBaseDomain?: string;
};

export type ProductionGateway = { readonly fetch: (request: Request) => Promise<Response> };

const PRODUCTION_POLICY: ServePolicy = {
  immutableCacheControl: "public, max-age=31536000, immutable",
  revalidateCacheControl: "public, no-cache",
};

export function createProductionGateway(options: ProductionGatewayOptions): ProductionGateway {
  const siteBaseDomain = normalizeBaseDomain(options.siteBaseDomain);
  const separation: { previewBaseDomain?: string; managementHost?: string } = {};
  if (options.previewBaseDomain !== undefined) separation.previewBaseDomain = options.previewBaseDomain;
  if (options.managementHost !== undefined) separation.managementHost = options.managementHost;
  assertSiteDomainSeparate(siteBaseDomain, separation);
  const { releases, artifacts } = options;
  const { load } = createDescriptorCache(artifacts);

  async function handle(request: Request): Promise<Response> {
    const target = splitRequestTarget(request.url);
    const projectId = target && parseSiteHost(target.authority, siteBaseDomain);
    if (!target || !projectId) return bare(404);
    if (request.method !== "GET" && request.method !== "HEAD") return bare(405, { Allow: "GET, HEAD" });

    const release = releases.current(projectId); // read per request, never cached
    if (!release) return bare(404);
    const path = parseServePath(target.rawPath);
    if (!path) return bare(400);

    const loaded = await load(release.projectId, release.digest);
    if (!loaded) return bare(404);
    return serveArtifactPath(loaded, path, request, PRODUCTION_POLICY);
  }

  return {
    fetch: async (request) => {
      try {
        return await handle(request);
      } catch {
        return bare(500); // never leak internals or paths
      }
    },
  };
}
