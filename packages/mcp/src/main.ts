#!/usr/bin/env bun
/**
 * stdio MCP server for ManyForge. It runs on the agent's machine and only calls the REST API with
 * `MANYFORGE_URL` / `MANYFORGE_TOKEN`. stdout carries the protocol, so diagnostics go to stderr and
 * never contain the token.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ManyForgeClientError } from "@manyforge/sdk";
import { UploadRootError } from "@manyforge/mcp-tools";
import { loadMcpConfig, McpConfigError } from "./config";
import { createMcpServerFromConfig } from "./server";

try {
  const server = await createMcpServerFromConfig(loadMcpConfig(process.env));
  await server.connect(new StdioServerTransport());
} catch (error) {
  if (error instanceof McpConfigError) console.error(error.message);
  else if (error instanceof UploadRootError) console.error(`invalid upload root: ${error.message} (MANYFORGE_UPLOAD_ROOT, or the working directory by default)`);
  else if (error instanceof ManyForgeClientError) console.error(`invalid configuration: ${error.message}`);
  else console.error("manyforge-mcp failed to start");
  process.exit(1);
}
