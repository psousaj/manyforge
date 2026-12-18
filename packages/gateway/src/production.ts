/**
 * Production-serving core: `{projectSiteLabel}.<siteBaseDomain>` -> the project's live release.
 *
 * Trust model and assumptions (shared serving code is in `serve.ts`):
 * - Public by design: artifact serving reads and sets no cookies. (`/api/auth/*` is the exception:
 *   it is reserved for ManyForge Auth, see `auth-route.ts`.) Customer exposure still
 *   needs separate owner approval (ADR 0007); this handler is not a listener.
 * - The host label is one of: the project's site slug, its site short id (`s-<12 characters>`), or
 *   the legacy label, the project id in its canonical `prj_<uuid>` form with `_` swapped for `-`
 *   (see `projectSiteLabel`). The slug and the short id are resolved by `resolveSiteLabel`, for live projects only;
 *   a project with any other id shape has no legacy host. The project id is public on the legacy host,
 *   which is acceptable because it confers no access. Unknown hosts, unknown projects and projects with no release are the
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
import type { AnyArtifactStore } from "@manyforge/artifacts";
import type { ReleaseStore } from "@manyforge/storage";
import { classifyAuthPath, forwardAuth, type AuthRoutes, type PeerInfo } from "./auth-route";
import { assertFlatLayout, assertSiteDomainSeparate, normalizeBaseDomain, parseSiteHost, siteHostLabel, type HostLayout } from "./host";
import { parseServePath, splitRequestTarget } from "./path";
import type { DynamicHosting } from "./proxy";
import { bare, createDescriptorCache, loadOr503, serveArtifactPath, type ServePolicy } from "./serve";

export type ProductionGatewayOptions = {
  /** e.g. `sites.example.com`; projects are served at `<projectSiteLabel>.sites.example.com`. */
  readonly siteBaseDomain: string;
  /**
   * Host layout (see `HostLayout`); defaults to `nested`. In the flat layout the sites share the
   * one base domain with previews and management, and the separation guards below are replaced by
   * the flat ones.
   */
  readonly layout?: HostLayout;
  readonly releases: Pick<ReleaseStore, "current">;
  readonly artifacts: Pick<AnyArtifactStore, "lookup" | "open">;
  /**
   * Host of the management interface, if the operator wants it checked. Nested layout:
   * construction throws if it equals the site base domain, sits under it, or is an ancestor of it.
   * Flat layout: it must be exactly one label under the base domain that does not start with
   * `prj-` or `pv-` (see `assertFlatLayout`).
   */
  readonly managementHost?: string;
  /**
   * Base domain of the preview gateway, if the operator wants it checked. Nested layout (previews
   * live at `<id>.preview.<previewBaseDomain>`): construction throws if the site base domain
   * equals, is an ancestor of, or sits anywhere under `previewBaseDomain` (so `sites.example.com`
   * is refused when `previewBaseDomain` is `example.com`). Flat layout: it must equal
   * `siteBaseDomain`.
   */
  readonly previewBaseDomain?: string;
  /**
   * ManyForge Auth. Without it `/api/auth/*` is an empty 404 (never an artifact file). With it,
   * the site's project is answered whether or not a release is published.
   */
  readonly auth?: AuthRoutes;
  /** Canonical IP literals of reverse proxies whose `X-Forwarded-For` may be believed. */
  readonly trustedProxies?: ReadonlySet<string>;
  /**
   * Dynamic hosting (ADR 0012): when the live release is a dynamic artifact the request is proxied to its
   * instance (all the allowed methods) instead of served from the store. Without it every artifact is served
   * as static files, exactly as before.
   */
  readonly dynamic?: DynamicHosting;
  /**
   * Customer-owned domains (issue #15): maps a request authority that is not a `prj-` host to the project that serves it, or
   * `undefined`. Only the caller's active, serving domains may resolve. A project served this way is the same project as
   * on its `prj-` host (same releases, same auth), with one difference: a tenant cookie that names a `Domain` is always dropped.
   */
  readonly resolveProject?: (authority: string) => string | undefined;
  /**
   * Maps a single host label under `siteBaseDomain` that is not the legacy `prj-<uuid>` shape (a site slug or a site short id) to the
   * LIVE project it names, or `undefined`. Without it only the legacy label is served. The project is the same project, with the same
   * releases and auth, as on its `prj-` host.
   */
  readonly resolveSiteLabel?: (label: string) => string | undefined;
};

export type ProductionGateway = {
  /** `peer` identifies the connection (Bun's `server`); it only feeds the auth client address. */
  readonly fetch: (request: Request, peer?: PeerInfo) => Promise<Response>;
};

const PRODUCTION_POLICY: ServePolicy = {
  immutableCacheControl: "public, max-age=31536000, immutable",
  revalidateCacheControl: "public, no-cache",
};

export function createProductionGateway(options: ProductionGatewayOptions): ProductionGateway {
  const siteBaseDomain = normalizeBaseDomain(options.siteBaseDomain);
  if (options.layout === "flat") {
    if (options.previewBaseDomain !== undefined && normalizeBaseDomain(options.previewBaseDomain) !== siteBaseDomain) {
      throw new TypeError("in the flat layout previewBaseDomain must equal siteBaseDomain");
    }
    if (options.managementHost !== undefined) assertFlatLayout(options.managementHost, siteBaseDomain);
  } else {
    const separation: { previewBaseDomain?: string; managementHost?: string } = {};
    if (options.previewBaseDomain !== undefined) separation.previewBaseDomain = options.previewBaseDomain;
    if (options.managementHost !== undefined) separation.managementHost = options.managementHost;
    assertSiteDomainSeparate(siteBaseDomain, separation);
  }
  const { releases, artifacts } = options;
  const { load } = createDescriptorCache(artifacts);

  const trustedProxies = options.trustedProxies ?? new Set<string>();

  /** The project of a `<label>.<siteBaseDomain>` host: the legacy `prj-<uuid>` label names its project, any other label is looked up. */
  function siteProjectOf(authority: string): string | undefined {
    const legacy = parseSiteHost(authority, siteBaseDomain);
    if (legacy !== undefined || options.resolveSiteLabel === undefined) return legacy;
    const label = siteHostLabel(authority, siteBaseDomain);
    return label === undefined ? undefined : options.resolveSiteLabel(label);
  }

  async function handle(request: Request, peer: PeerInfo | undefined): Promise<Response> {
    const target = splitRequestTarget(request.url);
    const siteProject = target && siteProjectOf(target.authority);
    const projectId = siteProject || (target && options.resolveProject?.(target.authority));
    const customHost = !siteProject;
    if (!target || !projectId) return bare(404);

    // Reserved before the release lookup and artifact resolution: an artifact file never answers it.
    const authPath = classifyAuthPath(target.rawPath);
    if (authPath !== "none") {
      if (authPath === "invalid") return bare(400);
      if (options.auth === undefined) return bare(404);
      return forwardAuth({ auth: options.auth, projectId, request, target, surface: "site", peer, trustedProxies });
    }
    const release = releases.current(projectId); // read per request, never cached
    // A dynamic release takes every method the proxy allows; a static one (or none) keeps GET and HEAD only.
    if (release !== undefined && options.dynamic?.isDynamic(projectId, release.digest) === true) {
      return options.dynamic.handle({
        request,
        target,
        surface: "site",
        projectId,
        expectedDigest: release.digest,
        layout: options.layout ?? "nested",
        ...(customHost ? { customHost: true } : {}),
        peer,
        trustedProxies,
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") return bare(405, { Allow: "GET, HEAD" });
    if (!release) return bare(404);
    const path = parseServePath(target.rawPath);
    if (!path) return bare(400);

    const loaded = await loadOr503(load, release.projectId, release.digest);
    if (loaded instanceof Response) return loaded;
    if (!loaded) return bare(404);
    return serveArtifactPath(loaded, path, request, PRODUCTION_POLICY);
  }

  return {
    fetch: async (request, peer) => {
      try {
        return await handle(request, peer);
      } catch {
        return bare(500); // never leak internals or paths
      }
    },
  };
}
