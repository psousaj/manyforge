/**
 * Composition root: one `fetch` that serves management, previews and production sites, selected
 * by the request authority only.
 *
 * - `<managementHost>[:port]` (exact match, nothing else) -> management API
 * - `<32-hex>.preview.<previewBaseDomain>` -> preview gateway
 * - `prj-<uuid>.<siteBaseDomain>` -> production gateway
 * - anything else -> empty 404
 *
 * The gateway constructors re-run the domain-separation guards, so an overlapping layout fails
 * at construction. TLS is terminated outside this process (a reverse proxy), which is why the
 * URLs handed out are `https://` and the preview cookie is `Secure`. Customer exposure remains
 * unapproved under ADR 0007; binding beyond loopback is the operator's decision.
 */
import { chmod, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { openArtifactStore, type ArtifactLimits, type ArtifactStore } from "@manyforge/artifacts";
import { createPreviewGateway, createProductionGateway, parsePreviewHost, parseSiteHost } from "@manyforge/gateway";
import {
  DeploymentStore,
  openStorage,
  PreviewStore,
  ReleaseStore,
  TokenStore,
  type Storage,
} from "@manyforge/storage";
import { createManagementApp, maxUploadBodyBytes } from "./app";
import type { ServerConfig } from "./config";

/** Admission limits for uploaded artifacts (tighter than the store's persisted-format bounds). */
export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = Object.freeze({
  maxEntries: 5_000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxPathBytes: 512,
});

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
  readonly config: Pick<ServerConfig, "mode" | "managementHost" | "previewBaseDomain" | "siteBaseDomain" | "previewSecret">;
  readonly storage: Storage;
  readonly artifacts: ArtifactStore;
};

export type Server = {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly tokens: TokenStore;
  /** Largest request body any route accepts; use as the transport-level cap. */
  readonly maxRequestBodyBytes: number;
};

const empty = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

export function createServer(options: CreateServerOptions): Server {
  const { config, storage, artifacts } = options;
  const clock = options.clock ?? Date.now;
  const limits = options.limits ?? DEFAULT_ARTIFACT_LIMITS;

  const projects = new DeploymentStore(storage.db);
  const tokens = new TokenStore(storage.db, { clock });
  const previews = new PreviewStore(storage.db, { clock });
  const releases = new ReleaseStore(storage.db, { clock });

  // Constructing the gateways applies the domain-separation guards (throws on any overlap).
  const previewGateway = createPreviewGateway({
    baseDomain: config.previewBaseDomain,
    secret: config.previewSecret,
    previews,
    artifacts,
    managementHost: config.managementHost,
    now: clock,
  });
  const productionGateway = createProductionGateway({
    siteBaseDomain: config.siteBaseDomain,
    releases,
    artifacts,
    managementHost: config.managementHost,
    previewBaseDomain: config.previewBaseDomain,
  });
  const app = createManagementApp({
    mode: config.mode,
    previewBaseDomain: config.previewBaseDomain,
    siteBaseDomain: config.siteBaseDomain,
    previewSecret: config.previewSecret,
    storage,
    projects,
    tokens,
    previews,
    releases,
    artifacts,
    limits,
    maxConcurrentUploadsPerProject: options.maxConcurrentUploadsPerProject ?? 2,
    maxConcurrentUploads: options.maxConcurrentUploads ?? 8,
    uploadTimeoutMs: options.uploadTimeoutMs ?? 300_000,
    now: clock,
    onInternalError: options.onInternalError ?? ((error) => console.error("internal error:", error)),
  });

  const managementHost = config.managementHost.toLowerCase();

  async function route(request: Request): Promise<Response> {
    const authority = /^https?:\/\/([^/?#]*)/.exec(request.url)?.[1]?.toLowerCase();
    if (authority === undefined) return empty(404);
    if (authority === managementHost || (authority.startsWith(`${managementHost}:`) && /^[0-9]{1,5}$/.test(authority.slice(managementHost.length + 1)))) {
      return app.handle(request);
    }
    if (parsePreviewHost(authority, config.previewBaseDomain) !== undefined) return previewGateway.fetch(request);
    if (parseSiteHost(authority, config.siteBaseDomain) !== undefined) return productionGateway.fetch(request);
    return empty(404);
  }

  return {
    tokens,
    maxRequestBodyBytes: maxUploadBodyBytes(limits),
    fetch: async (request) => {
      try {
        return await route(request);
      } catch (error) {
        (options.onInternalError ?? ((e) => console.error("internal error:", e)))(error);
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

/**
 * Opens the data root, builds the server and binds it. The admin token is bootstrapped only after
 * the socket is bound, so a failed bind never creates a credential. If the one-time print then
 * fails, the token just created is revoked before the error is rethrown, so the next start
 * bootstraps (and shows) a fresh one instead of being blocked by a token nobody saw.
 */
export async function startServer(config: ServerConfig, options: StartOptions = {}): Promise<RunningServer> {
  const limits = options.limits ?? DEFAULT_ARTIFACT_LIMITS;
  const storeRoot = await prepareDataRoot(config.dataRoot);
  const storage = openStorage(join(config.dataRoot, "manyforge.db"));
  let listener: ReturnType<typeof Bun.serve> | undefined;
  try {
    const artifacts = await openArtifactStore({ root: storeRoot, limits });
    const server = createServer({ ...options, config, storage, artifacts, limits });
    listener = Bun.serve({
      hostname: config.listenAddress,
      port: config.listenPort,
      maxRequestBodySize: server.maxRequestBodyBytes,
      idleTimeout: 30,
      fetch: server.fetch,
    });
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
    await listener?.stop(true);
    storage.close();
    throw error;
  }
  const bound = listener;
  return {
    hostname: bound.hostname ?? config.listenAddress,
    port: bound.port ?? config.listenPort,
    stop: async () => {
      await bound.stop(true);
      storage.close();
    },
  };
}
