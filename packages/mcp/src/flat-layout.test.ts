import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@manyforge/sdk";
import { inProcessFetch, makeTree, type TempTree } from "@manyforge/sdk/test-support";
import { call, FLAT_BASE, FLAT_MGMT, setup, type Env } from "@manyforge/server/test-support";
import { createMcpServer } from "./index";

let env: Env;
let tree: (TempTree & { dist: string }) | undefined;
let close: () => Promise<void> = async () => undefined;
beforeEach(async () => {
  env = await setup({ layout: "flat" });
});
afterEach(async () => {
  await close();
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
  await tree?.cleanup();
});

describe("MCP tools against a flat-layout server", () => {
  test("create_project and deploy_preview return the flat siteUrl and preview URLs", async () => {
    const client = createClient({ baseUrl: `https://${FLAT_MGMT}`, token: env.adminToken, fetch: inProcessFetch(env) });
    const server = createMcpServer({ client, uploadRoot: null });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const agent = new Client({ name: "test-agent", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), agent.connect(clientSide)]);
    await agent.listTools();
    close = async () => {
      await agent.close();
      await server.close();
    };
    const use = async (name: string, args: Record<string, unknown>) =>
      (await agent.callTool({ name, arguments: args })) as unknown as { isError?: boolean; structuredContent: any };

    const created = await use("create_project", {});
    expect(created.isError).toBeUndefined();
    const { projectId, siteUrl } = created.structuredContent;
    expect(siteUrl).toBe(`https://${created.structuredContent.siteShortId}.${FLAT_BASE}/`);
    expect(created.structuredContent.siteUrls).toContain(`https://prj-${projectId.slice(4)}.${FLAT_BASE}/`);

    tree = await makeTree({ "index.html": "<h1>mcp flat</h1>" });
    const deployed = await use("deploy_preview", { project_id: projectId, directory: tree.dist });
    expect(deployed.isError).toBeUndefined();
    const d = deployed.structuredContent;
    expect(d.url).toBe(`https://pv-${d.previewId}.${FLAT_BASE}/`);
    expect(new URL(d.accessUrl).host).toBe(new URL(d.url).host);
    const exchange = await call(env.server, new URL(d.accessUrl).host, `/${new URL(d.accessUrl).search}`);
    expect(exchange.status).toBe(303);
  });
});
