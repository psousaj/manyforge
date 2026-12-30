/**
 * `POST /mcp`: the remote MCP endpoint (Streamable HTTP, stateless, JSON responses).
 *
 * Every request is authenticated and served on its own: a fresh `McpServer` and transport per request,
 * nothing kept between requests. The tools are the shared remote tool set. They call the management
 * API through the SDK client pointed at the in-process app with a short-lived `mfi_` credential bound
 * to the grant's scope, so every authorization, quota and artifact check is the one the REST API
 * already enforces; nothing here widens what a grant may do.
 *
 * - Only OAuth access tokens (`mfat_`) bound to this exact resource are accepted. The long-lived
 *   `mfk_` API tokens are accepted only when `MANYFORGE_MCP_ALLOW_STATIC_TOKENS=1`. `mfi_` secrets
 *   never authenticate here.
 * - A request with an `Origin` that is not on the allow-list is refused (DNS-rebinding defence); with
 *   no `Origin` header (non-browser clients) it passes.
 * - Unexpected errors are reported to `onInternalError` reduced to a name.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AGENT_GUIDE,
  createOAuthAdminTools,
  createTools,
  GUIDE_URI,
  registerTools,
  SERVER_INSTRUCTIONS,
  type ToolDefinition,
} from "@manyforge/mcp-tools";
import { createClient, type ManyForgeClient } from "@manyforge/sdk";
import type { OAuthStore, TokenScope, TokenStore } from "@manyforge/storage";
import { json } from "./errors";
import type { InternalCredentials } from "./internal-credentials";
import { listClientViews } from "./oauth/views";

export const MCP_PATH = "/mcp";
export const MCP_BODY_LIMIT = 4 * 1024 * 1024;
export const MCP_SERVER_VERSION = "0.1.0";
/** The one scope name this server advertises; access itself is decided by the grant. */
export const MCP_SCOPE = "manyforge";

/** What a request's grant allows, for the pieces (upload tools) that need to bind state to it. */
export type McpRequestContext = {
  readonly grantId: string | undefined;
  readonly scope: TokenScope;
  readonly client: ManyForgeClient;
};

export type McpEndpointDeps = {
  readonly issuer: string;
  readonly resource: string;
  readonly store: OAuthStore;
  readonly tokens: Pick<TokenStore, "authenticate">;
  readonly internal: InternalCredentials;
  /** The management app: the SDK client's `fetch` hands requests straight to it. */
  readonly app: { readonly handle: (request: Request) => Response | Promise<Response> };
  readonly allowedOrigins: readonly string[];
  readonly allowStaticTokens: boolean;
  /** Extra tools for one request (the upload tools), bound to the request's grant. */
  readonly extraTools?: (context: McpRequestContext) => readonly ToolDefinition[];
  readonly onInternalError: (error: unknown) => void;
};

export type McpEndpoint = {
  /** `undefined` when the path is not `/mcp`. */
  readonly handle: (request: Request) => Promise<Response | undefined>;
};

const BEARER = /^Bearer ([^\s]+)$/i;

function sanitizeError(error: unknown): Error {
  const name = error instanceof Error ? error.name : "Error";
  return new Error(`mcp endpoint failed (${name})`);
}

export function createMcpEndpoint(deps: McpEndpointDeps): McpEndpoint {
  const metadataUrl = `${deps.issuer}/.well-known/oauth-protected-resource/mcp`;
  const origins = new Set(deps.allowedOrigins);

  const bridge = (input: string, init?: RequestInit): Promise<Response> => Promise.resolve(deps.app.handle(new Request(input, init)));

  function corsHeaders(origin: string | null): Record<string, string> {
    return origin === null ? {} : { "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Expose-Headers": "WWW-Authenticate" };
  }

  function unauthorized(presented: boolean, origin: string | null): Response {
    const params = [`resource_metadata="${metadataUrl}"`, `scope="${MCP_SCOPE}"`, ...(presented ? ['error="invalid_token"'] : [])];
    return json(
      401,
      { error: { code: "unauthorized", message: "a valid OAuth access token is required" } },
      { "WWW-Authenticate": `Bearer ${params.join(", ")}`, ...corsHeaders(origin) },
    );
  }

  /** The grant behind a bearer token, `undefined` when there is none, `null` when it is not acceptable. */
  function authenticate(request: Request): { grantId: string | undefined; scope: TokenScope } | null | undefined {
    const header = request.headers.get("authorization");
    const secret = header === null ? undefined : BEARER.exec(header)?.[1];
    if (secret === undefined) return undefined;
    if (secret.startsWith("mfat_")) {
      const access = deps.store.authenticateAccess(secret, deps.resource);
      return access === undefined ? null : { grantId: access.grantId, scope: access.scope };
    }
    if (secret.startsWith("mfk_") && deps.allowStaticTokens) {
      const scope = deps.tokens.authenticate(secret);
      return scope === undefined ? null : { grantId: undefined, scope };
    }
    return null; // mfi_, mfk_ while static tokens are off, anything else
  }

  async function serve(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin !== null && !origins.has(origin)) {
      return json(403, { error: { code: "origin_not_allowed", message: "this origin is not allowed" } });
    }
    const cors = corsHeaders(origin);
    if (request.method === "OPTIONS" && origin !== null) {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
          "Access-Control-Max-Age": "600",
        },
      });
    }

    const who = authenticate(request);
    if (who === undefined || who === null) return unauthorized(who === null, origin);
    if (request.method !== "POST") {
      return json(405, { error: { code: "method_not_allowed", message: "this endpoint accepts POST only" } }, { Allow: "POST", ...cors });
    }

    // No grant id: the caller presented a static `mfk_` token.
    const credential = deps.internal.mint(who.scope, who.grantId === undefined ? "admin_token" : "mcp_grant");
    // In-process: there is no network to save, so compressing would only cost this server CPU and memory.
    const client = createClient({ baseUrl: deps.issuer, token: credential.secret, fetch: bridge, compressUploads: false });
    const context: McpRequestContext = { grantId: who.grantId, scope: who.scope, client };
    const remoteAdmin =
      who.scope.kind === "admin"
        ? createOAuthAdminTools({
            // Unapproved registrations are anybody's: the agent does not get to read what they put in their names.
            listClients: () => listClientViews(deps.store).filter((client) => client.approvedAt !== null),
            revokeClient: (clientId) => {
              if (deps.store.getClient(clientId) === undefined) return "not_found";
              return deps.store.revokeClient(clientId) ? "revoked" : "already_revoked";
            },
          })
        : [];
    const server = new McpServer({ name: "manyforge", version: MCP_SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
    registerTools(
      server,
      createTools({ client, surface: "remote", guide: AGENT_GUIDE, remoteUploads: deps.extraTools?.(context) ?? [], remoteAdmin }),
    );
    server.registerResource(
      "agent-guide",
      GUIDE_URI,
      { title: "ManyForge agent guide", description: "How to deploy a static site with ManyForge and which tools change what.", mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: AGENT_GUIDE }] }),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      // Stateless: no session id, plain JSON responses, nothing outlives the request.
      enableJsonResponse: true,
      maxRequestBodySize: MCP_BODY_LIMIT,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      for (const [name, value] of Object.entries(cors)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    } finally {
      credential.dispose();
      await server.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  }

  return {
    handle: async (request) => {
      if (new URL(request.url).pathname !== MCP_PATH) return undefined;
      try {
        return await serve(request);
      } catch (error) {
        deps.onInternalError(sanitizeError(error));
        return json(500, { error: { code: "internal_error", message: "internal error" } });
      }
    },
  };
}
