import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient, type ManyForgeClient } from "@manyforge/sdk";
import { createTools, registerTools, resolveUploadRoot } from "@manyforge/mcp-tools";
import type { McpConfig } from "./config";

export const SERVER_NAME = "manyforge";
export const SERVER_VERSION = "0.1.0";

export type CreateMcpServerOptions = {
  readonly client: ManyForgeClient;
  /** Confinement for local directories; `null` (explicitly unrestricted) lifts it. */
  readonly uploadRoot: string | null;
};

/** Registers the ManyForge tools on a new MCP server; transport is attached by the caller. */
export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Hosts compiled static sites. Flow: create_project, then deploy_preview with the local dist directory, share the returned accessUrl with the customer, and call publish only after they approve that digest. rollback and delete_preview are destructive. Optional project auth: set_auth_enabled provisions it, set_auth_provider adds Google or GitHub sign-in (the client secret passes through your context; never echo it).",
    },
  );
  registerTools(server, createTools({ client: options.client, surface: "local", localUploads: { uploadRoot: options.uploadRoot } }));
  return server;
}

/**
 * Builds the client from configuration; the token goes only to the SDK's Authorization header.
 * Validates the upload root first and throws `UploadRootError` if it is unusable.
 */
export async function createMcpServerFromConfig(config: McpConfig): Promise<McpServer> {
  const uploadRoot = config.uploadRoot === null ? null : await resolveUploadRoot(config.uploadRoot);
  return createMcpServer({ client: createClient({ baseUrl: config.baseUrl, token: config.token }), uploadRoot });
}
