/**
 * Composition root: one `fetch` that serves management, previews and production sites, selected
 * by the request authority only.
 *
 * - `<managementHost>[:port]` (exact match, nothing else) -> management API
 * - `<32-hex>.preview.<previewBaseDomain>` -> preview gateway (flat layout: `pv-<32-hex>.<base>`)
 * - `prj-<uuid>.<siteBaseDomain>` -> production gateway
 * - anything else -> empty 404
 *
 * Every pattern is an exact match; in the flat layout (one shared base domain) the three are
 * disjoint by construction, the management label being guarded against `prj-*` and `pv-*`.
 * The gateway constructors re-run the domain-separation guards, so an overlapping layout fails
 * at construction. TLS is terminated outside this process (a reverse proxy), which is why the
 * URLs handed out are `https://` and the preview cookie is `Secure`. Customer exposure remains
 * unapproved under ADR 0007; binding beyond loopback is the operator's decision.
 */
import { statfsSync } from "node:fs";
import { chmod, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_ARTIFACT_LIMITS, type AnyArtifactStore, type ArtifactLimits } from "@manyforge/artifacts";
import { openConfiguredArtifactStore } from "./blob-store";
import { AppDatabaseProvisioner, AppDatabaseQuotaWatcher, createAppDatabaseCrypto } from "@manyforge/app-database";
import { AuthInstanceManager, AuthProvisioner, createAuthCrypto } from "@manyforge/auth-service";
import { DataProvisioner } from "@manyforge/data-service";
import { capacityCheckFor, runOnceWhenReady, startCapacityWatch, type CapacityState, type CapacityWatch } from "./pg-capacity";
import {
  canonicalIp,
  createDynamicHosting,
  createPreviewGateway,
  createProductionGateway,
  parsePreviewHost,
  parseSiteHost,
  projectSiteLabel,
  splitRequestTarget,
  type AuthRoutes,
  type HostLayout,
  type PeerInfo,
  type SessionLookup,
} from "@manyforge/gateway";
import {
  ArtifactRuntimeStore,
  type AppDatabaseRow,
  DeploymentStore,
  DomainStore,
  ENV_HKDF_INFO,
  OAuthStore,
  openStorage,
  ProjectAppDatabaseStore,
  ProjectAuthStore,
  ProjectDataStore,
  PreviewStore,
  ProjectEnvStore,
  ReleaseStore,
  TokenStore,
  type Storage,
} from "@manyforge/storage";
import { createManagementApp, maxUploadBodyBytes, type AppDatabaseAdmin, type AuthAdmin } from "./app";
import { runtimePreflight } from "./runtime-preflight";
import type { HostingBackend } from "./hosting-api";
import {
  ASK_LISTEN_ADDRESS,
  createAskHandler,
  createCertificateDecider,
  type CertificateDecision,
} from "./certificate-ask";
import { createSecretBox, type SecretBox } from "@manyforge/secrets";
import { ARTIFACT_HOSTING_MODE, type McpConfig, type ServerConfig } from "./config";
import { createOAuthServer, type OAuthServer, type OAuthServerDeps } from "./oauth/oauth-server";
import { createDocsSite } from "./docs-site";
import { InternalCredentials } from "./internal-credentials";
import { createMcpEndpoint, type McpEndpoint } from "./mcp-endpoint";
import { UploadStaging, prepareStagingRoot, type UploadStagingOptions } from "./mcp-uploads";
import { createRemoteUploadTools } from "@manyforge/mcp-tools";
import { ApiError, errorResponse } from "./errors";
import { CaddyProvider } from "./domains/caddy-provider";
import { CloudflareSaasProvider } from "./domains/cloudflare";
import { DnsTxtVerifier } from "./domains/txt-verifier";
import { DomainReconciler } from "./domains/reconciler";
import { DomainService } from "./domains/service";
import { ProviderError, type DomainProvider } from "./domains/provider";
import type { TxtVerifier } from "./domains/txt-verifier";
import { systemClock, type Clock, type ManagedEnvSource, type ManagedReadinessOutcome, type Supervisor } from "@manyforge/hosting";

// Admission limits for uploaded artifacts live in @manyforge/artifacts so the SDK shares them.
export { DEFAULT_ARTIFACT_LIMITS };

export type TuningOptions = {
  readonly limits?: ArtifactLimits;
  readonly maxConcurrentUploadsPerProject?: number;
  readonly maxConcurrentUploads?: number;
  readonly uploadTimeoutMs?: number;
  /** Trusted epoch-millisecond clock shared by all stores; defaults to `Date.now`. */
  readonly clock?: () => number;
  readonly onInternalError?: (error: unknown) => void;
};

export type CreateServerOptions = TuningOptions & {
  readonly config: Pick<ServerConfig, "mode" | "managementHost" | "previewBaseDomain" | "siteBaseDomain" | "previewSecret"> & {
    /** Defaults to `nested`. In `flat`, previews, sites and management share one base domain. */
    readonly hostLayout?: HostLayout;
  };
  readonly storage: Storage;
  readonly artifacts: AnyArtifactStore;
  /** ManyForge Auth, mounted at `/api/auth` on site and preview hosts. Without it those paths are 404. */
  readonly auth?: AuthRoutes;
  /** Live PostgreSQL capacity state. When configured, Auth is unavailable until capacity is verified. */
  readonly authCapacityState?: () => CapacityState;
  /**
   * Resolves the signed-in user for SSR apps (ADR 0014 B6). Present exactly when `auth` is configured; the dynamic
   * proxy sets `x-manyforge-auth-state`/`x-manyforge-auth-user` on every proxied request.
   */
  readonly resolveSession?: (projectId: string, cookieHeader: string | null, surface: "site" | "preview", clientIp: string | undefined) => Promise<SessionLookup>;
  /** The management API's side of ManyForge Auth (enable, providers). Without it those routes answer `503 auth_unavailable`. */
  readonly authAdmin?: AuthAdmin;
  /** The management API's side of the per-project app databases (ADR 0014). Without it those routes answer `503 app_database_unavailable`. */
  readonly appDatabaseAdmin?: AppDatabaseAdmin;
  /**
   * Seals per-project environment values (HKDF info `mf-env-v1`, ADR 0012); `startServer` builds it from
   * `MANYFORGE_SECRETS_KEY`. Without it the `/env` routes answer `503 env_unavailable`.
   */
  readonly envBox?: SecretBox;
  /** IP literals of reverse proxies whose `X-Forwarded-For` may be believed (see docs/auth.md). */
  readonly trustedProxies?: readonly string[];
  /**
   * The hosting supervisor and its stores (ADR 0012). With it the gateways proxy dynamic artifacts to their
   * instances and the management API previews, publishes and reports on them. Without it every artifact is served
   * as static files and the runtime routes answer `503 runtime_unavailable`. `startServer` does not build one yet
   * (`artifact-hosting` mode still refuses to start): it is injected here by tests.
   */
  readonly hosting?: HostingBackend;
  /**
   * The remote MCP authorization server. Without it every OAuth and well-known path answers 404, like
   * any unknown path on the management host.
   */
  readonly mcp?: McpConfig;
  /**
   * Receives the connecting peer address of the first request that has one, once, so the operator can see
   * which address a proxy connects from and put it in `MANYFORGE_TRUSTED_PROXIES`. Only the address, never
   * anything else from the request. Defaults to a line on stderr.
   */
  readonly observePeer?: (address: string) => void;
  /** Where the remote upload tools stage files (`<dataRoot>/mcp-staging`); required with `mcp`. See `prepareStagingRoot`. */
  readonly mcpStagingRoot?: string;
  /** Limits and timings of the remote upload staging; for tests and tuning. */
  readonly uploadTuning?: Partial<Omit<UploadStagingOptions, "root" | "limits" | "now">>;
  /** Limits and the password verifier of the authorization server; for tests and tuning. */
  readonly oauthTuning?: Partial<Pick<OAuthServerDeps, "limits" | "verifyPassword">>;
  /**
   * Customer-owned domains (issue #15, ADR 0013). Without it the `/domains` routes answer `503 domains_unavailable` and no
   * custom host is ever served. `startServer` builds it from `MANYFORGE_DOMAIN_PROVIDER` and the settings next to it.
   */
  readonly domains?: DomainsSetup;
};

export type DomainsSetup = {
  readonly provider: DomainProvider;
  readonly verifier: TxtVerifier;
  /** What the customer's CNAME points to. */
  readonly cnameTarget: string;
  /** The Cloudflare zone's name, when known: refused as a customer domain. */
  readonly zoneName?: string;
  readonly maxPerProject?: number;
  readonly maxTotal?: number;
  /** Drives the reconciler; defaults to real timers. */
  readonly clock?: Clock;
  /** Hostnames at the provider that no row accounts for (reported at startup, never deleted). */
  readonly onOrphans?: (orphans: readonly { readonly id: string; readonly hostname: string }[]) => void;
  /** Provider failures (fixed messages, no credentials); defaults to a line on stderr. */
  readonly onProviderError?: (error: ProviderError) => void;
};

export type Server = {
  /** `peer` is Bun's `server` (for the connection's address); it is only used for auth client IPs. */
  readonly fetch: (request: Request, peer?: PeerInfo) => Promise<Response>;
  readonly tokens: TokenStore;
  /** OAuth clients, grants and tokens of the remote MCP endpoint (used by the authorization server). */
  readonly oauth: OAuthStore;
  /** Removes expired remote-upload sessions and their staged files. Call it periodically. */
  readonly sweepUploads: () => Promise<void>;
  /** Deletes all staged remote uploads (shutdown). */
  readonly shutdownUploads: () => Promise<void>;
  /** In-process credentials of live `/mcp` requests; empty between requests (tests assert it). */
  readonly internalCredentials: InternalCredentials;
  /** Largest request body any route accepts; use as the transport-level cap. */
  readonly maxRequestBodyBytes: number;
  /**
   * Whether a TLS certificate may be issued for a name: only for the management host, an existing
   * project's site host and a live preview's host (Caddy's on-demand `ask`, see `certificate-ask.ts`).
   */
  readonly decideCertificate: (name: string) => CertificateDecision;
  /** Custom domains: the service behind the routes and the reconciler `startServer` runs; absent when the feature is off. */
  readonly domains?: { readonly service: DomainService; readonly reconciler: DomainReconciler };
};

const empty = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/**
 * A secondary domain of a project answers `308` to the same path and query on the primary. The target is `https://<primary>`
 * from the routing table, followed by the path and query exactly as the client sent them; nothing of the request decides the host.
 */
function redirectToPrimary(request: Request, primary: string): Response {
  const target = splitRequestTarget(request.url);
  if (target === undefined) return empty(400);
  const query = target.rawQuery === undefined ? "" : `?${target.rawQuery}`;
  return new Response(null, {
    status: 308,
    headers: {
      Location: `https://${primary}${target.rawPath}${query}`,
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function createServer(options: CreateServerOptions): Server {
  const { config, storage, artifacts } = options;
  const clock = options.clock ?? Date.now;
  const limits = options.limits ?? DEFAULT_ARTIFACT_LIMITS;
  const authCapacityReady = (projectId: string): boolean => {
    if (options.authCapacityState === undefined || options.authCapacityState() === "ok") return true;
    const row = options.authAdmin?.store.get(projectId);
    // Preserve the manager's disabled/not-found response without allowing a ready Auth project to
    // open a PostgreSQL pool while the connection budget is unknown or insufficient.
    return row === undefined || !row.enabled || row.state !== "ready";
  };

  const projects = new DeploymentStore(storage.db);
  const tokens = new TokenStore(storage.db, { clock });
  const previews = new PreviewStore(storage.db, { clock });
  const releases = new ReleaseStore(storage.db, { clock });
  const oauth = new OAuthStore(storage.db, { clock });
  const runtimes = new ArtifactRuntimeStore(storage.db, { clock });
  const env = options.envBox === undefined ? undefined : new ProjectEnvStore(storage.db, options.envBox, { clock });

  const trustedProxies = new Set<string>();
  for (const proxy of options.trustedProxies ?? []) {
    const canonical = canonicalIp(proxy);
    if (canonical === undefined) throw new TypeError("trustedProxies must be IP literals");
    trustedProxies.add(canonical);
  }
  const authOptions = {
    ...(options.auth !== undefined
        ? {
          auth: {
            handle: async (projectId: string, request: Request, routeOptions?: { readonly surface: "site" | "preview" }) =>
              authCapacityReady(projectId) ? await options.auth!.handle(projectId, request, routeOptions) : empty(503),
          },
        }
      : {}),
    trustedProxies,
  };
  const dynamic =
    options.hosting === undefined
      ? undefined
      : createDynamicHosting({
          router: options.hosting.supervisor,
          runtimes,
          ...(options.hosting.maxRequestBytes !== undefined ? { maxRequestBytes: options.hosting.maxRequestBytes } : {}),
          ...(options.resolveSession !== undefined
            ? {
                resolveSession: (...args: Parameters<NonNullable<CreateServerOptions["resolveSession"]>>) =>
                  authCapacityReady(args[0])
                    ? options.resolveSession!(...args)
                    : Promise.resolve({ state: "unavailable" as const }),
              }
            : {}),
        });

  const onInternalError = options.onInternalError ?? ((error: unknown) => console.error("internal error:", error));
  const domainService =
    options.domains === undefined
      ? undefined
      : new DomainService({
          store: new DomainStore(storage.db, { clock }),
          provider: options.domains.provider,
          verifier: options.domains.verifier,
          clock,
          cnameTarget: options.domains.cnameTarget,
          reserved: [
            config.siteBaseDomain,
            config.previewBaseDomain,
            config.managementHost,
            options.domains.cnameTarget,
            ...(options.domains.zoneName !== undefined ? [options.domains.zoneName] : []),
          ].map((name) => name.toLowerCase()),
          ...(options.domains.maxPerProject !== undefined ? { maxPerProject: options.domains.maxPerProject } : {}),
          ...(options.domains.maxTotal !== undefined ? { maxTotal: options.domains.maxTotal } : {}),
          // The project's auth instance is built for the site origin; when the primary host changes it must be rebuilt.
          onPrimaryChange: (projectId) => void options.authAdmin?.retire?.(projectId).catch(() => undefined),
          onError: (error) => {
            if (error instanceof ProviderError) (options.domains?.onProviderError ?? ((e: ProviderError) => console.error(`manyforge-domains: ${e.message}`)))(error);
            else onInternalError(error);
          },
        });
  const domainReconciler =
    options.domains === undefined || domainService === undefined
      ? undefined
      : new DomainReconciler({
          service: domainService,
          clock: options.domains.clock ?? systemClock,
          onError: (error) => onInternalError(error),
          onOrphans: (orphans) => {
            if (options.domains?.onOrphans !== undefined) options.domains.onOrphans(orphans);
            else console.error(`manyforge-domains: ${orphans.length} hostname(s) at the provider are not accounted for by any domain (not deleted): ${orphans.map((o) => o.hostname).join(", ")}`);
          },
        });

  // Constructing the gateways applies the domain-separation guards (throws on any overlap).
  const layout: HostLayout = config.hostLayout ?? "nested";
  const previewGateway = createPreviewGateway({
    baseDomain: config.previewBaseDomain,
    layout,
    secret: config.previewSecret,
    previews,
    artifacts,
    managementHost: config.managementHost,
    now: clock,
    ...(dynamic !== undefined ? { dynamic } : {}),
    ...authOptions,
  });
  const productionGateway = createProductionGateway({
    siteBaseDomain: config.siteBaseDomain,
    layout,
    releases,
    artifacts,
    managementHost: config.managementHost,
    previewBaseDomain: config.previewBaseDomain,
    ...(dynamic !== undefined ? { dynamic } : {}),
    // A customer's own domain serves the same site as its `prj-` host; only an active, serving domain resolves.
    ...(domainService !== undefined
      ? {
          resolveProject: (authority: string) => {
            const route = domainService.resolve(authority);
            return route?.kind === "serve" ? route.projectId : undefined;
          },
        }
      : {}),
    ...authOptions,
  });
  // The in-process REST client of `/mcp` presents short-lived `mfi_` credentials; they resolve before
  // the token store, and only inside this process (see `route`, which refuses them from outside).
  const internal = new InternalCredentials();
  const appTokens = {
    authenticate: (secret: string) => internal.resolve(secret) ?? tokens.authenticate(secret),
    issueProjectToken: (projectId: string) => tokens.issueProjectToken(projectId),
  };
  const app = createManagementApp({
    auth:
      options.authAdmin === undefined || options.authCapacityState === undefined
        ? options.authAdmin
        : { ...options.authAdmin, capacityState: options.authCapacityState },
    ...(options.appDatabaseAdmin !== undefined ? { appDatabase: options.appDatabaseAdmin } : {}),
    mode: config.mode,
    hostLayout: layout,
    previewBaseDomain: config.previewBaseDomain,
    siteBaseDomain: config.siteBaseDomain,
    previewSecret: config.previewSecret,
    storage,
    projects,
    tokens: appTokens,
    previews,
    releases,
    artifacts,
    runtimes,
    ...(options.hosting !== undefined ? { hosting: options.hosting } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(domainService !== undefined ? { domains: domainService } : {}),
    oauth,
    unlockLogin: () => (oauthServer === undefined ? oauth.audit({ event: "unlock" }) : oauthServer.unlock()),
    limits,
    maxConcurrentUploadsPerProject: options.maxConcurrentUploadsPerProject ?? 2,
    maxConcurrentUploads: options.maxConcurrentUploads ?? 8,
    uploadTimeoutMs: options.uploadTimeoutMs ?? 300_000,
    now: clock,
    onInternalError: options.onInternalError ?? ((error) => console.error("internal error:", error)),
  });

  const managementHost = config.managementHost.toLowerCase();
  let peerObserved = false;
  const observePeer =
    options.observePeer ??
    ((address: string) =>
      console.error(`manyforge: the first request came from peer address ${address}; if that is a reverse proxy, list it in MANYFORGE_TRUSTED_PROXIES`));
  // ISSUER and RESOURCE come from configuration only, never from a request header.
  const oauthServer: OAuthServer | undefined =
    options.mcp === undefined
      ? undefined
      : createOAuthServer({
          issuer: `https://${managementHost}`,
          resource: `https://${managementHost}/mcp`,
          store: oauth,
          projects,
          operatorPasswordHash: options.mcp.operatorPasswordHash,
          trustedProxies,
          now: clock,
          onInternalError,
          ...options.oauthTuning,
        });

  if (options.mcp !== undefined && options.mcpStagingRoot === undefined) {
    throw new TypeError("mcpStagingRoot is required when the remote MCP endpoint is enabled");
  }
  const staging =
    options.mcpStagingRoot === undefined
      ? undefined
      : new UploadStaging({ root: options.mcpStagingRoot, limits, now: clock, ...options.uploadTuning });
  const mcpEndpoint: McpEndpoint | undefined =
    options.mcp === undefined
      ? undefined
      : createMcpEndpoint({
          issuer: `https://${managementHost}`,
          resource: `https://${managementHost}/mcp`,
          store: oauth,
          tokens,
          internal,
          app,
          allowedOrigins: options.mcp.allowedOrigins,
          allowStaticTokens: options.mcp.allowStaticTokens,
          extraTools: (context) =>
            staging === undefined
              ? []
              : createRemoteUploadTools(staging.hooksFor(context.grantId ?? `static:${JSON.stringify(context.scope)}`, context.client)),
          onInternalError,
        });

  // Public documentation: needs no configuration besides the management host.
  const docsSite = createDocsSite({ managementHost });

  async function route(request: Request, peer: PeerInfo | undefined): Promise<Response> {
    const authority = /^https?:\/\/([^/?#]*)/.exec(request.url)?.[1]?.toLowerCase();
    if (authority === undefined) return empty(404);
    if (authority === managementHost || (authority.startsWith(`${managementHost}:`) && /^[0-9]{1,5}$/.test(authority.slice(managementHost.length + 1)))) {
      const docsResponse = docsSite.handle(request);
      if (docsResponse !== undefined) return docsResponse;
      const mcpResponse = await mcpEndpoint?.handle(request);
      if (mcpResponse !== undefined) return mcpResponse;
      const oauthResponse = await oauthServer?.handle(request, peer);
      if (oauthResponse !== undefined) return oauthResponse;
      // `mfi_` credentials exist only inside this process; one arriving over the network is never valid.
      if (/^Bearer mfi_/i.test(request.headers.get("authorization") ?? "")) {
        return errorResponse(
          new ApiError(401, "unauthorized", "a valid bearer token is required", { headers: { "WWW-Authenticate": 'Bearer realm="manyforge"' } }),
        );
      }
      return app.handle(request);
    }
    if (parsePreviewHost(authority, config.previewBaseDomain, layout) !== undefined) return previewGateway.fetch(request, peer);
    if (parseSiteHost(authority, config.siteBaseDomain) !== undefined) return productionGateway.fetch(request, peer);
    // A customer's own domain (issue #15), after every platform pattern: those are reserved, so a custom host can never be one.
    const custom = domainService?.resolve(authority);
    if (custom?.kind === "serve") return productionGateway.fetch(request, peer);
    if (custom?.kind === "redirect") return redirectToPrimary(request, custom.to);
    return empty(404);
  }

  return {
    tokens,
    oauth,
    internalCredentials: internal,
    sweepUploads: async () => staging?.sweep(),
    shutdownUploads: async () => staging?.shutdown(),
    ...(domainService !== undefined && domainReconciler !== undefined ? { domains: { service: domainService, reconciler: domainReconciler } } : {}),
    maxRequestBodyBytes: maxUploadBodyBytes(limits),
    decideCertificate: createCertificateDecider({
      managementHost: config.managementHost,
      hostLayout: layout,
      previewBaseDomain: config.previewBaseDomain,
      siteBaseDomain: config.siteBaseDomain,
      projects,
      previews,
      // Only when ManyForge's own Caddy issues the certificates; with Cloudflare for SaaS the edge holds them.
      ...(domainService !== undefined && options.domains?.provider.name === "caddy" ? { customDomains: domainService } : {}),
    }),
    fetch: async (request, peer) => {
      if (!peerObserved && peer !== undefined) {
        let address: string | undefined;
        try {
          address = peer.requestIP(request)?.address;
        } catch {
          address = undefined;
        }
        if (address !== undefined) {
          peerObserved = true;
          observePeer(address);
        }
      }
      try {
        return await route(request, peer);
      } catch (error) {
        onInternalError(error);
        return empty(500);
      }
    },
  };
}

export type RunningServer = {
  readonly hostname: string;
  readonly port: number;
  readonly stop: () => Promise<void>;
};

export type StartOptions = TuningOptions & {
  /** Receives the bootstrap admin token text exactly once; defaults to stdout. */
  readonly print?: (text: string) => void;
  /** Tests only: replaces the public-DNS TXT lookup of custom domains. */
  readonly txtVerifier?: TxtVerifier;
  /** Test-only observer/injection points for exercising startServer's runtime wiring without KVM or PostgreSQL. */
  readonly appDatabaseRuntimeForTest?: (runtime: AppDatabaseRuntime) => void;
  readonly startHostingRuntimeForTest?: (
    input: import("./hosting-runtime").HostingRuntimeInput,
  ) => Promise<import("./hosting-runtime").HostingRuntime>;
  readonly skipRuntimePreflightForTest?: boolean;
};

async function prepareDataRoot(dataRoot: string): Promise<string> {
  let info;
  try {
    info = await stat(dataRoot);
  } catch {
    throw new Error("MANYFORGE_DATA_ROOT must be an existing directory");
  }
  if (!info.isDirectory()) throw new Error("MANYFORGE_DATA_ROOT must be a directory");
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error("MANYFORGE_DATA_ROOT must be owned by the user running ManyForge");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error("MANYFORGE_DATA_ROOT must not be accessible by group or others (use mode 0700)");
  }
  const storeRoot = join(dataRoot, "store");
  try {
    await mkdir(storeRoot, { mode: 0o700 });
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
  await chmod(storeRoot, 0o700);
  return storeRoot;
}

type AuthRuntime = {
  readonly manager: AuthInstanceManager;
  readonly admin: AuthAdmin;
  /** The startup capacity check of the platform PostgreSQL, retried in the background while it cannot be reached. */
  readonly capacity: CapacityWatch;
  readonly reconcileInBackground: () => void;
  readonly close: () => Promise<void>;
};

/**
 * ManyForge Auth's platform side: the provisioner, the instance manager and a PostgreSQL capacity
 * check. Refuses to start when `max_connections` cannot hold every instance's pool; an
 * unreachable PostgreSQL is only a warning (static hosting must not depend on it, and each
 * request then answers 503 until it is back).
 */
async function startAuth(
  config: ServerConfig,
  auth: NonNullable<ServerConfig["auth"]>,
  storage: Storage,
  customOrigin: (projectId: string) => string | undefined,
): Promise<AuthRuntime> {
  // One check covers auth plus whatever is on (Data, app databases). Too few connections refuses to start; an unreachable PostgreSQL does not,
  // and is retried in the background until it answers.
  const capacity = await startCapacityWatch({
    ...capacityCheckFor(auth.databaseUrl, { data: config.dataEnabled === true, appDatabases: config.appDatabase !== undefined }),
    log: (line) => console.error(line),
  });
  if (auth.trustedProxies.length === 0) {
    console.error(
      "manyforge-auth: MANYFORGE_TRUSTED_PROXIES is not set; rate limits use the connecting address, which is a proxy's behind one (required before customer exposure)",
    );
  }
  const crypto = createAuthCrypto({ masterKey: auth.authKey });
  const store = new ProjectAuthStore(storage.db);
  const provisioner = new AuthProvisioner({
    config: auth,
    store,
    crypto,
    onFailure: (report) =>
      console.error(`manyforge-auth: provisioning failed (${report.reason}${report.code !== undefined ? ` ${report.code}` : ""})`),
  });
  let manager: AuthInstanceManager;
  try {
    manager = new AuthInstanceManager({
      store,
      provisioner,
      crypto,
      siteOrigin: (projectId) => {
        const label = projectSiteLabel(projectId);
        if (label === undefined) return undefined;
        // The project's active primary custom domain, when it has one, is the origin its auth is configured for.
        return customOrigin(projectId) ?? `https://${label}.${config.siteBaseDomain}`;
      },
    });
  } catch (error) {
    capacity.stop();
    await provisioner.close();
    throw error;
  }
  const reconcile = runOnceWhenReady({
    capacity,
    run: async () => {
      const report = await provisioner.reconcile();
      if (report.attempted > 0) {
        console.error(`manyforge-auth: reconciled ${report.attempted} project(s), ${report.failed.length} failed`);
      }
    },
    onError: () => console.error("manyforge-auth: reconcile failed"),
  });
  return {
    manager,
    capacity,
    admin: { store, provisioner, crypto, retire: (projectId) => manager.retire(projectId) },
    reconcileInBackground: () => reconcile.arm(),
    close: async () => {
      capacity.stop();
      await reconcile.close();
      await manager.close();
      await provisioner.close();
    },
  };
}

type DataRuntime = {
  readonly provisioner: DataProvisioner;
  readonly reconcileInBackground: () => void;
  readonly close: () => Promise<void>;
};

/**
 * ManyForge Data's platform side for now: the provisioner and a background reconcile. There are no
 * routes yet (Block 2). The connection-capacity check already ran in `startAuth`, with the larger
 * requirement, because Data needs auth and shares its admin URL.
 */
function startData(auth: NonNullable<ServerConfig["auth"]>, storage: Storage, capacity: CapacityWatch): DataRuntime {
  const provisioner = new DataProvisioner({
    config: auth,
    store: new ProjectDataStore(storage.db),
    authStore: new ProjectAuthStore(storage.db),
    crypto: createAuthCrypto({ masterKey: auth.authKey }),
    onFailure: (report) =>
      console.error(`manyforge-data: provisioning failed (${report.reason}${report.code !== undefined ? ` ${report.code}` : ""})`),
  });
  const reconcile = runOnceWhenReady({
    capacity,
    run: async () => {
      const report = await provisioner.reconcile();
      if (report.attempted > 0) {
        console.error(`manyforge-data: reconciled ${report.attempted} project(s), ${report.failed.length} failed`);
      }
    },
    onError: () => console.error("manyforge-data: reconcile failed"),
  });
  return {
    provisioner,
    reconcileInBackground: () => reconcile.arm(),
    close: async () => {
      await reconcile.close();
      await provisioner.close();
    },
  };
}

/**
 * Opens the data root, builds the server and binds it. The admin token is bootstrapped only after
 * the socket is bound, so a failed bind never creates a credential. If the one-time print then
 * fails, the token just created is revoked before the error is rethrown, so the next start
 * bootstraps (and shows) a fresh one instead of being blocked by a token nobody saw.
 */
/** The environment variable a workload receives for its app database (ADR 0014). */
const APP_DATABASE_ENV_NAME = "DATABASE_URL";
/** Read-only mount of the PostgreSQL data volume. Only statfs is called; the platform never reads database files. */
const APP_DATABASE_DATA_VOLUME_PATH = "/run/manyforge-pgdata";

export type AppDatabaseRuntime = {
  readonly admin: AppDatabaseAdmin;
  readonly managed: ManagedEnvSource;
  readonly reconcileBeforeHosting: (
    withMaintenance?: <T>(projectId: string, scope: "production" | "preview", operation: () => Promise<T>) => Promise<T>,
  ) => Promise<ManagedReadinessOutcome>;
  readonly startQuotaWatcher: () => void;
  readonly setCapacityWatch: (watch: CapacityWatch) => void;
  readonly setCredentialMaintenance: (
    withMaintenance: <T>(projectId: string, scope: "production" | "preview", operation: () => Promise<T>) => Promise<T>,
  ) => void;
  readonly retryStartupReconciliation: (
    withMaintenance?: <T>(projectId: string, scope: "production" | "preview", operation: () => Promise<T>) => Promise<T>,
  ) => Promise<ManagedReadinessOutcome>;
  readonly close: () => Promise<void>;
};

/** Narrow injection points used by real-PostgreSQL construction tests; production callers omit this object. */
export type AppDatabaseConstructionTestHooks = {
  readonly gatePort?: number;
  readonly databaseAllocationReady?: () => boolean;
  readonly diskCapacity?: () => { readonly freeBytes: number; readonly floorBytes: number };
  readonly onVerifierWrite?: (projectId: string, scope: "production" | "preview") => void | Promise<void>;
};

/** Shared production binding between quota resume and the supervisor's project/scope maintenance gate. */
export function bindAppDatabaseCredentialMaintenance(
  appDatabase: AppDatabaseRuntime,
  supervisor: Pick<Supervisor, "withCredentialMaintenance">,
): void {
  appDatabase.setCredentialMaintenance(supervisor.withCredentialMaintenance.bind(supervisor));
}

/**
 * The platform side of the per-project app databases (ADR 0014): the provisioner over the auth admin URL (the unix
 * socket), the sealed passwords under `MANYFORGE_SECRETS_KEY`, and the managed `DATABASE_URL` the supervisor injects in
 * memory. Built only when both ManyForge Auth and `MANYFORGE_APP_DATABASE_ADDRESS` are configured, which is also when
 * the connection-capacity check already added the app databases' 18 connections.
 */
export function startAppDatabase(
  config: ServerConfig,
  auth: NonNullable<ServerConfig["auth"]>,
  appDatabase: NonNullable<ServerConfig["appDatabase"]>,
  secretsKey: NonNullable<ServerConfig["secretsKey"]>,
  storage: Storage,
  testHooks: AppDatabaseConstructionTestHooks = {},
): AppDatabaseRuntime {
  const crypto = createAppDatabaseCrypto({ masterKey: secretsKey.masterKey });
  const store = new ProjectAppDatabaseStore(storage.db);
  const stopStateLogging = subscribeAppDatabaseStateLogs(store);
  const provisioner = new AppDatabaseProvisioner({
    config: { databaseUrl: auth.databaseUrl },
    store,
    crypto,
    gate: { address: appDatabase.address, port: testHooks.gatePort ?? appDatabase.port },
    capacityReady: () => capacityWatch?.state() === "ok",
    databaseAllocationReady: testHooks.databaseAllocationReady ?? (() => {
      try {
        const fs = statfsSync(APP_DATABASE_DATA_VOLUME_PATH);
        return Number(fs.bavail) * Number(fs.bsize) >= config.runtime!.hosting.minFreeDiskBytes;
      } catch {
        return false;
      }
    }),
    ...(testHooks.onVerifierWrite !== undefined ? { onVerifierWrite: testHooks.onVerifierWrite } : {}),
    onFailure: (report) =>
      console.error(`manyforge-appdb: provisioning failed (${report.reason}${report.code !== undefined ? ` ${report.code}` : ""})`),
  });
  const quotaWatcher = new AppDatabaseQuotaWatcher({
    store,
    pool: provisioner.adminPool,
    withScopeLock: (projectId, scope, work) => provisioner.withScopeLock(projectId, scope, work),
    onResumeProvisioning: async (projectId, scope) => (await provisioner.ensureProvisioned(projectId, scope)).ok,
    onError: () => console.error("manyforge-appdb: quota check failed"),
    onMeasurementFailure: (row) =>
      console.error(`manyforge-appdb: ALERT quota measurement stale for ${row.projectId}/${row.scope}`),
  });
  let capacityWatch: CapacityWatch | undefined;
  let managedReconciliation: Promise<ManagedReadinessOutcome> | undefined;
  let managedReconciliationOutcome: ManagedReadinessOutcome | "pending" = "pending";
  let credentialMaintenance:
    | (<T>(projectId: string, scope: "production" | "preview", operation: () => Promise<T>) => Promise<T>)
    | undefined;
  const pendingStartupReconciliation = new Map<string, { readonly projectId: string; readonly scope: "production" | "preview" }>();
  // The password never leaves the supervisor's frame: it is handed to the guest process and fed to the log redactor, nothing stores or returns it.
  const managed: ManagedEnvSource = {
    readiness() {
      if (capacityWatch?.state() === "insufficient") return "unavailable";
      return managedReconciliationOutcome;
    },
    hasIntent(projectId, scope) {
      const row = store.get(projectId, scope);
      return row !== undefined && row.deletedAt === null;
    },
    forScope(projectId, scope) {
      const connection = provisioner.connectionFor(projectId, scope);
      if (connection === undefined) return undefined;
      return {
        values: Object.freeze({ [APP_DATABASE_ENV_NAME]: connection.url }),
        version: connection.secretVersion,
        extraSecrets: Object.freeze({ DATABASE_PASSWORD: connection.password }),
        privateAddresses: Object.freeze([appDatabase.address]),
      };
    },
    subscribe(listener) {
      return store.onChange(() => listener());
    },
  };
  return {
    admin: {
      store,
      provisioner,
      envName: APP_DATABASE_ENV_NAME,
      setQuota: (projectId, scope, quotaBytes) => quotaWatcher.setQuota(projectId, scope, quotaBytes),
      setQuotaWithOutcome: (projectId, scope, quotaBytes) => quotaWatcher.setQuotaWithOutcome(projectId, scope, quotaBytes),
      applyQuota: (projectId, scope) => quotaWatcher.applyQuota(projectId, scope),
      applyQuotaWithOutcome: (projectId, scope) => quotaWatcher.applyQuotaWithOutcome(projectId, scope),
      quotaApplyUsesMaintenance: true,
      diskCapacity: testHooks.diskCapacity ?? (() => {
        const fs = statfsSync(APP_DATABASE_DATA_VOLUME_PATH);
        return { freeBytes: Number(fs.bavail) * Number(fs.bsize), floorBytes: config.runtime!.hosting.minFreeDiskBytes };
      }),
      capacityState: () => capacityWatch?.state() ?? "pending",
    },
    managed,
    reconcileBeforeHosting: (withMaintenance) => {
      if (managedReconciliation !== undefined) return managedReconciliation;
      if (capacityWatch === undefined) return Promise.resolve("unavailable");
      managedReconciliation = capacityWatch.waitForReady().then(async (availability): Promise<ManagedReadinessOutcome> => {
        managedReconciliationOutcome = availability === "ready" ? "pending" : availability;
        if (availability !== "ready") {
          console.error(`manyforge-appdb: startup reconciliation not run (${availability})`);
          return availability;
        }
        try {
          credentialMaintenance = withMaintenance ?? credentialMaintenance;
          const report = await provisioner.reconcile(credentialMaintenance);
          pendingStartupReconciliation.clear();
          for (const failed of report.failed) {
            const key = `${failed.projectId}/${failed.scope}`;
            pendingStartupReconciliation.set(key, { projectId: failed.projectId, scope: failed.scope });
          }
          if (report.attempted > 0) {
            console.error(`manyforge-appdb: reconciled ${report.attempted} database(s), ${report.failed.length} failed`);
          }
          managedReconciliationOutcome = "ready";
          return "ready";
        } catch (error) {
          for (const row of store.listNeedingReconcile()) {
            pendingStartupReconciliation.set(`${row.projectId}/${row.scope}`, { projectId: row.projectId, scope: row.scope });
          }
          // The capacity gate is ready; an individual durable intent remains gated by its missing per-scope snapshot.
          managedReconciliationOutcome = "ready";
          console.error(`manyforge-appdb: startup reconciliation failed (${error instanceof Error ? error.name : "error"})`);
          return "ready";
        }
      }).finally(() => {
        managedReconciliation = undefined;
      });
      return managedReconciliation;
    },
    retryStartupReconciliation: async (withMaintenance): Promise<ManagedReadinessOutcome> => {
      if (withMaintenance !== undefined) credentialMaintenance = withMaintenance;
      if (pendingStartupReconciliation.size === 0) return managedReconciliationOutcome === "pending" ? "ready" : managedReconciliationOutcome;
      if (capacityWatch === undefined) return "unavailable";
      if (managedReconciliation !== undefined) return managedReconciliation;
      const targets = [...pendingStartupReconciliation.values()];
      const retry = provisioner.reconcile(credentialMaintenance, targets).then((report): ManagedReadinessOutcome => {
        const stillFailed = new Set(report.failed.map((row) => `${row.projectId}/${row.scope}`));
        for (const target of targets) {
          const key = `${target.projectId}/${target.scope}`;
          if (!stillFailed.has(key)) pendingStartupReconciliation.delete(key);
        }
        for (const failed of report.failed) {
          pendingStartupReconciliation.set(`${failed.projectId}/${failed.scope}`, { projectId: failed.projectId, scope: failed.scope });
        }
        return "ready";
      }).catch((error: unknown): ManagedReadinessOutcome => {
        console.error(`manyforge-appdb: startup reconciliation retry failed (${error instanceof Error ? error.name : "error"})`);
        return "ready";
      }).finally(() => {
        managedReconciliation = undefined;
      });
      managedReconciliation = retry;
      return retry;
    },
    startQuotaWatcher: () => quotaWatcher.start(),
    setCapacityWatch: (watch) => {
      capacityWatch = watch;
    },
    setCredentialMaintenance: (withMaintenance) => {
      credentialMaintenance = withMaintenance;
      quotaWatcher.setCredentialMaintenance(withMaintenance);
    },
    close: async () => {
      try {
        await quotaWatcher.close();
        await provisioner.close();
      } finally {
        stopStateLogging();
      }
    },
  };
}

const APP_DATABASE_LOG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const APP_DATABASE_LOG_STATES = new Set(["ready", "suspended", "failed", "provisioning"]);

/** Formats only fixed lifecycle fields; secret material and tenant configuration are never interpolated. */
export function appDatabaseStateLogLine(
  row: Pick<AppDatabaseRow, "projectId" | "scope" | "state" | "secretVersion">,
): string | undefined {
  if (
    !APP_DATABASE_LOG_ID.test(row.projectId) ||
    (row.scope !== "production" && row.scope !== "preview") ||
    !APP_DATABASE_LOG_STATES.has(row.state) ||
    !Number.isSafeInteger(row.secretVersion) ||
    row.secretVersion < 1
  ) {
    return undefined;
  }
  return `manyforge-appdb: database ${row.projectId}/${row.scope} state=${row.state} version=${row.secretVersion}`;
}

/** Logs only committed lifecycle/version transitions; other store changes remain invisible to this observer. */
export function subscribeAppDatabaseStateLogs(
  store: Pick<ProjectAppDatabaseStore, "onStateTransition">,
  log: (line: string) => void = (line) => console.error(line),
): () => void {
  return store.onStateTransition((row) => {
    const line = appDatabaseStateLogLine(row);
    if (line !== undefined) log(line);
  });
}

/**
 * `MANYFORGE_MODE=artifact-hosting` (ADR 0012) promises that dynamic artifacts run in BoxLite microVMs. A process in that
 * mode without the runtime's settings or the secrets key (only possible when a caller builds the config by hand;
 * `loadConfig` always supplies both) must not start: the alternative, accepting artifacts and letting the static
 * gateways serve them, would publish a tenant's server code as downloadable files.
 */
export function assertHostingRuntimeAvailable(config: Pick<ServerConfig, "mode"> & Partial<Pick<ServerConfig, "runtime" | "secretsKey">>): void {
  if (config.mode !== ARTIFACT_HOSTING_MODE) return;
  if (config.runtime === undefined || config.secretsKey === undefined) {
    throw new Error(
      `MANYFORGE_MODE=${ARTIFACT_HOSTING_MODE} needs the hosting runtime settings (MANYFORGE_RUNTIME_*) and MANYFORGE_SECRETS_KEY: ` +
        "no tenant code can run without them and dynamic artifacts are never served as static files. Use MANYFORGE_MODE=static-artifact-only.",
    );
  }
}

export async function startServer(config: ServerConfig, options: StartOptions = {}): Promise<RunningServer> {
  assertHostingRuntimeAvailable(config);
  const limits = options.limits ?? DEFAULT_ARTIFACT_LIMITS;
  const storeRoot = await prepareDataRoot(config.dataRoot);
  // Static and disabled modes never reach this: no BoxLite module is loaded, no directory or lock is created.
  if (config.mode === ARTIFACT_HOSTING_MODE && config.runtime !== undefined && options.skipRuntimePreflightForTest !== true) {
    runtimePreflight(config.runtime, { dataRoot: config.dataRoot });
  }
  const storage = openStorage(join(config.dataRoot, "manyforge.db"));
  let hostingRuntime: import("./hosting-runtime").HostingRuntime | undefined;
  let listener: ReturnType<typeof Bun.serve> | undefined;
  let askListener: ReturnType<typeof Bun.serve> | undefined;
  let authRuntime: AuthRuntime | undefined;
  let dataRuntime: DataRuntime | undefined;
  let appDatabaseRuntime: AppDatabaseRuntime | undefined;
  let uploadSweeper: ReturnType<typeof setInterval> | undefined;
  let domainReconciler: DomainReconciler | undefined;
  /** Set once the server exists; the auth instance manager asks it for a project's primary origin when it builds an instance. */
  let domainsService: DomainService | undefined;
  let shutdownUploads: (() => Promise<void>) | undefined;
  try {
    const { store: artifacts } = await openConfiguredArtifactStore(config, storeRoot, limits);
    const envBox =
      config.secretsKey === undefined ? undefined : createSecretBox({ masterKey: config.secretsKey.masterKey, info: ENV_HKDF_INFO });
    if (config.mode === ARTIFACT_HOSTING_MODE && config.runtime !== undefined && envBox !== undefined) {
      // The app databases ride the same platform PostgreSQL as ManyForge Auth (ADR 0014): their passwords are sealed with
      // the secrets key and injected into instances as a managed `DATABASE_URL`.
      const appDatabase =
        config.appDatabase !== undefined && config.auth !== undefined && config.secretsKey !== undefined
          ? startAppDatabase(config, config.auth, config.appDatabase, config.secretsKey, storage)
          : undefined;
      appDatabaseRuntime = appDatabase;
      if (appDatabaseRuntime !== undefined) options.appDatabaseRuntimeForTest?.(appDatabaseRuntime);
    }
    if (config.auth !== undefined) authRuntime = await startAuth(config, config.auth, storage, (projectId) => domainsService?.primaryOrigin(projectId));
    if (authRuntime !== undefined) appDatabaseRuntime?.setCapacityWatch(authRuntime.capacity);
    if (config.mode === ARTIFACT_HOSTING_MODE && config.runtime !== undefined && envBox !== undefined) {
      // Opens the adapter (its lock, the SDK, KVM) before anything is bound: a failure here is a refusal to start.
      const input: import("./hosting-runtime").HostingRuntimeInput = {
        config,
        runtime: config.runtime,
        storage,
        artifacts,
        envBox,
        ...(appDatabaseRuntime !== undefined ? { managed: appDatabaseRuntime.managed } : {}),
        ...(appDatabaseRuntime !== undefined
          ? {
              afterCleanupPump: () =>
                appDatabaseRuntime!.retryStartupReconciliation(
                  hostingRuntime!.supervisor.withCredentialMaintenance.bind(hostingRuntime!.supervisor),
                ).then(() => undefined),
            }
          : {}),
      };
      if (options.startHostingRuntimeForTest !== undefined) {
        hostingRuntime = await options.startHostingRuntimeForTest(input);
      } else {
        const { startHostingRuntime } = await import("./hosting-runtime");
        hostingRuntime = await startHostingRuntime(input);
      }
      if (appDatabaseRuntime !== undefined) bindAppDatabaseCredentialMaintenance(appDatabaseRuntime, hostingRuntime.supervisor);
    }
    if (config.auth !== undefined && config.dataEnabled === true && authRuntime !== undefined) {
      dataRuntime = startData(config.auth, storage, authRuntime.capacity);
    }
    const domains: DomainsSetup | undefined =
      config.domains === undefined
        ? undefined
        : {
            provider:
              config.domains.provider === "cloudflare" && config.domains.cloudflare !== undefined
                ? new CloudflareSaasProvider({ zoneId: config.domains.cloudflare.zoneId, apiToken: config.domains.cloudflare.apiToken })
                : new CaddyProvider(),
            verifier: options.txtVerifier ?? new DnsTxtVerifier(),
            cnameTarget: config.domains.cnameTarget,
            ...(config.domains.cloudflare?.zoneName !== undefined ? { zoneName: config.domains.cloudflare.zoneName } : {}),
          };
    const stagingRoot = config.mcp === undefined ? undefined : join(config.dataRoot, "mcp-staging");
    // Staged uploads never survive a restart: anything left from a previous run is deleted first.
    if (stagingRoot !== undefined) await prepareStagingRoot(stagingRoot);
    const server = createServer({
      ...options,
      config,
      storage,
      artifacts,
      limits,
      trustedProxies: config.trustedProxies,
      ...(authRuntime !== undefined
        ? {
            auth: authRuntime.manager,
            authCapacityState: () => authRuntime!.capacity.state(),
            authAdmin: authRuntime.admin,
            resolveSession: async (projectId, cookieHeader, surface, clientIp): Promise<SessionLookup> => {
              const resolution = await authRuntime!.manager.resolveSession(projectId, cookieHeader, surface, clientIp);
              if (typeof resolution === "string") return { state: resolution };
              return {
                state: "authenticated",
                user: {
                  userId: resolution.userId,
                  email: resolution.email,
                  name: resolution.name,
                  emailVerified: resolution.emailVerified,
                  sessionId: resolution.sessionId,
                  expiresAt: resolution.expiresAt,
                },
              };
            },
          }
        : {}),
      ...(appDatabaseRuntime !== undefined ? { appDatabaseAdmin: appDatabaseRuntime.admin } : {}),
      ...(envBox !== undefined ? { envBox } : {}),
      ...(hostingRuntime !== undefined ? { hosting: hostingRuntime.backend } : {}),
      ...(config.mcp !== undefined ? { mcp: config.mcp } : {}),
      ...(stagingRoot !== undefined ? { mcpStagingRoot: stagingRoot } : {}),
      ...(domains !== undefined ? { domains } : {}),
    });
    domainReconciler = server.domains?.reconciler;
    domainsService = server.domains?.service;
    if (config.mcp !== undefined) {
      uploadSweeper = setInterval(() => void server.sweepUploads().catch(() => console.error("manyforge-mcp: sweeping staged uploads failed")), 60_000);
      uploadSweeper.unref();
      shutdownUploads = server.shutdownUploads;
    }
    if (config.mcp !== undefined && config.trustedProxies.length === 0) {
      console.error(
        "manyforge-mcp: MANYFORGE_TRUSTED_PROXIES is not set; OAuth rate limits use the connecting address, which is a proxy's behind one (required before exposure)",
      );
    }
    listener = Bun.serve({
      hostname: config.listenAddress,
      port: config.listenPort,
      maxRequestBodySize: server.maxRequestBodyBytes,
      idleTimeout: 30,
      // Bun passes its server as the second argument; it tells the gateways who is connected.
      fetch: server.fetch,
    });
    if (config.tls !== undefined) {
      // Caddy's on-demand `ask`: loopback only, never the public listener, no other route.
      askListener = Bun.serve({
        hostname: ASK_LISTEN_ADDRESS,
        port: config.tls.askPort,
        maxRequestBodySize: 1024,
        idleTimeout: 10,
        fetch: createAskHandler({ port: config.tls.askPort, decide: server.decideCertificate }),
      });
    }
    // Reconcile pending auth/data intents once after readiness, or when PostgreSQL first becomes reachable if it was
    // still booting at startup (the capacity watch started above, before the socket bound, must not reconcile until now).
    authRuntime?.reconcileInBackground();
    dataRuntime?.reconcileInBackground();
    appDatabaseRuntime?.startQuotaWatcher();
    // Lists the provider's hostnames once (reporting orphans), then checks due domains every minute.
    domainReconciler?.start();
    // The BoxLite adapter's controller lock is already held. Start the listener first; recover PostgreSQL intents in the
    // background, and gate only workloads that declare DATABASE_URL while unrelated dynamic hosting reconciles immediately.
    const managedCredentialsReady = appDatabaseRuntime?.reconcileBeforeHosting(
      hostingRuntime?.supervisor.withCredentialMaintenance.bind(hostingRuntime.supervisor),
    ).catch((error: unknown): ManagedReadinessOutcome => {
      console.error(`manyforge-appdb: startup reconciliation failed (${error instanceof Error ? error.name : "error"})`);
      return "unavailable";
    });
    if (hostingRuntime !== undefined) void hostingRuntime.reconcile(managedCredentialsReady);
    const adminToken = server.tokens.createAdminTokenIfNone();
    if (adminToken !== undefined) {
      try {
        (options.print ?? ((text) => void process.stdout.write(text)))(
          `ManyForge admin token (shown once, not stored; save it now):\n${adminToken}\n`,
        );
      } catch (printError) {
        // The operator never saw this token, and an unseen admin would block the next bootstrap.
        let revoked = false;
        try {
          revoked = server.tokens.revoke(adminToken);
        } catch (revokeError) {
          throw new AggregateError([printError, revokeError], "admin token could not be shown or revoked");
        }
        if (!revoked) throw new AggregateError([printError], "admin token could not be shown or revoked");
        throw printError;
      }
    }
  } catch (error) {
    clearInterval(uploadSweeper);
    await askListener?.stop(true);
    await listener?.stop(true);
    await domainReconciler?.stop().catch(() => undefined);
    await shutdownUploads?.().catch(() => undefined);
    // Stop scheduling capacity-triggered reconciles before waiting on background work, so no new run starts in between.
    authRuntime?.capacity.stop();
    await dataRuntime?.close();
    await authRuntime?.close();
    await appDatabaseRuntime?.close();
    await hostingRuntime?.close();
    storage.close();
    throw error;
  }
  const bound = listener;
  const ask = askListener;
  const runtime = authRuntime;
  const data = dataRuntime;
  const hosting = hostingRuntime;
  const reconciler = domainReconciler;
  return {
    hostname: bound.hostname ?? config.listenAddress,
    port: bound.port ?? config.listenPort,
    stop: async () => {
      clearInterval(uploadSweeper);
      await ask?.stop(true);
      await bound.stop(true);
      await reconciler?.stop().catch(() => undefined);
      await shutdownUploads?.().catch(() => undefined);
      // Stop scheduling capacity-triggered reconciles before waiting on background work, so no new run starts in between.
      runtime?.capacity.stop();
      await data?.close();
      await runtime?.close();
      await appDatabaseRuntime?.close();
      await hosting?.close();
      storage.close();
    },
  };
}
