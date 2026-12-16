import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "@manyforge/sdk";
import { BASE_URL, inProcessFetch, makeTree, type TempTree } from "@manyforge/sdk/test-support";
import { setup, fakeAppDatabaseAdmin, FAKE_APP_DATABASE_PASSWORD, type Env } from "@manyforge/server/test-support";
import { createTools, registerTools, type ToolDefinition } from "./index";

type Result = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };

let env: Env;
let tree: (TempTree & { dist: string }) | undefined;
let closers: (() => Promise<void>)[];
beforeEach(async () => {
  env = await setup();
  closers = [];
  tree = undefined;
});
afterEach(async () => {
  for (const close of closers) await close();
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
  await tree?.cleanup();
});

async function connect(surface: "local" | "remote", extra: readonly ToolDefinition[] = []) {
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  const tools =
    surface === "local"
      ? createTools({ client, surface, localUploads: { uploadRoot: null } })
      : createTools({ client, surface, guide: "GUIDE TEXT", remoteUploads: extra });
  const server = new McpServer({ name: "t", version: "0.0.0" });
  registerTools(server, tools);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const agent = new Client({ name: "test-agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), agent.connect(clientSide)]);
  closers.push(async () => {
    await agent.close();
    await server.close();
  });
  const names = (await agent.listTools()).tools.map((t) => t.name).sort();
  const use = async (name: string, args: Record<string, unknown>) => (await agent.callTool({ name, arguments: args })) as unknown as Result;
  return { agent, names, use, client };
}

describe("publish direct", () => {
  test.each(["local", "remote"] as const)("the input schema has an optional boolean direct and the description states when to use it (%s)", async (surface) => {
    const { agent } = await connect(surface);
    const publish = (await agent.listTools()).tools.find((t) => t.name === "publish")!;
    const schema = publish.inputSchema as { properties: Record<string, { type?: string }>; required?: string[]; additionalProperties?: boolean };
    expect(schema.properties.direct?.type).toBe("boolean");
    expect(schema.required).toEqual(expect.not.arrayContaining(["direct"]));
    expect(schema.required).toEqual(expect.arrayContaining(["project_id", "digest", "expected_current_digest"]));
    expect(schema.additionalProperties).toBe(false);
    expect(publish.description).toMatch(/direct/);
    expect(publish.description).toMatch(/explicitly asked/i);
    expect(publish.description).toMatch(/hotfix/i);
    expect(publish.description).toMatch(/health/i);
  });

  test.each(["local", "remote"] as const)("direct: true publishes a never previewed digest and get_releases reports its source (%s)", async (surface) => {
    const { client, use } = await connect(surface);
    const project = await client.createProject();
    tree = await makeTree({ "index.html": "<h1>hi</h1>" });
    const uploaded = await client.uploadArtifactFromDirectory(project.id, tree.dist);

    const refused = await use("publish", { project_id: project.id, digest: uploaded.digest, expected_current_digest: null });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("digest_not_publishable");

    const published = await use("publish", { project_id: project.id, digest: uploaded.digest, expected_current_digest: null, direct: true });
    expect(published.isError).toBeUndefined();
    expect(published.structuredContent).toMatchObject({ projectId: project.id, digest: uploaded.digest, seq: 1, changed: true });
    const releases = (await use("get_releases", { project_id: project.id })).structuredContent;
    expect(releases.history).toEqual([expect.objectContaining({ seq: 1, action: "publish", source: "direct" })]);
  });

  test("direct must be a boolean and an unknown digest stays a 404", async () => {
    const { client, use } = await connect("remote");
    const project = await client.createProject();
    const before = (await use("get_releases", { project_id: project.id })).structuredContent.history.length;
    const bad = await use("publish", { project_id: project.id, digest: "a".repeat(64), expected_current_digest: null, direct: "yes" });
    expect(bad.isError).toBe(true);
    const unknown = await use("publish", { project_id: project.id, digest: "a".repeat(64), expected_current_digest: null, direct: true });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.structuredContent ?? unknown.content)).toContain("artifact_not_found");
    expect((await use("get_releases", { project_id: project.id })).structuredContent.history.length).toBe(before);
  });
});

describe("create_preview", () => {
  test.each(["local", "remote"] as const)("previews an already uploaded digest on the %s surface", async (surface) => {
    const { client, use } = await connect(surface);
    const project = await client.createProject();
    tree = await makeTree({ "index.html": "<h1>hi</h1>" });
    const uploaded = await client.uploadArtifactFromDirectory(project.id, tree.dist);

    const created = await use("create_preview", { project_id: project.id, digest: uploaded.digest, ttl_seconds: 120, slug: "client-review" });
    expect(created.isError).toBeUndefined();
    const p = created.structuredContent;
    expect(p).toMatchObject({ projectId: project.id, digest: uploaded.digest });
    expect(p.previewId).toBe("client-review");
    expect(p.previewId).toMatch(/\S/);
    expect(new URL(p.accessUrl).host).toBe(new URL(p.url).host);
    expect(new URL(p.accessUrl).searchParams.get("k")).toMatch(/^[a-z0-9]{10}$/);
    expect(Date.parse(p.expiresAt) - env.clock.now).toBe(120_000);
    expect((await use("revoke_preview_access", { project_id: project.id, preview_id: p.previewId })).structuredContent).toEqual({
      projectId: project.id,
      previewId: p.previewId,
      revoked: true,
    });

    // the default lifetime is applied when ttl_seconds is omitted
    const dflt = await use("create_preview", { project_id: project.id, digest: uploaded.digest });
    expect(Date.parse(dflt.structuredContent.expiresAt) - env.clock.now).toBe(3_600_000);
  });

  test("an unknown digest is a typed API error, and bad input is rejected before the call", async () => {
    const { client, use } = await connect("remote");
    const project = await client.createProject();
    const missing = await use("create_preview", { project_id: project.id, digest: "0".repeat(64) });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0]!.text).error).toMatchObject({ kind: "api", code: "artifact_not_found" });

    for (const bad of [{ digest: "XYZ" }, { digest: "0".repeat(64), ttl_seconds: 0 }, { digest: "0".repeat(64), extra: 1 }]) {
      const result = await use("create_preview", { project_id: project.id, ...bad }).catch((e: Error) => e);
      const rejected = result instanceof Error || (result as Result).isError === true;
      expect(rejected).toBe(true);
    }
  });
});

describe("app databases", () => {
  test.each(["local", "remote"] as const)("rotation guidance is read-only polling, never a second destructive rotation (%s)", async (surface) => {
    const { agent } = await connect(surface);
    const tools = (await agent.listTools()).tools;
    const rotate = tools.find((tool) => tool.name === "rotate_database_password")!;
    expect(rotate.description).toMatch(/202/);
    expect(rotate.description).toMatch(/converging/);
    expect(rotate.description).toMatch(/get_database/);
    expect(rotate.description).toMatch(/do not rotate again/i);
    expect(rotate.description).toMatch(/504/);
    expect(rotate.description).not.toMatch(/app_database_workload_convergence_failed/);
    expect(rotate.description).not.toMatch(/retry after Retry-After/i);
    const get = tools.find((tool) => tool.name === "get_database")!;
    expect(get.description).toMatch(/measurementStale/);
    expect(get.description).toMatch(/convergence/);
    expect(get.description).toMatch(/state/);
    const schema = rotate.outputSchema as { properties: Record<string, { description?: string }> };
    expect(schema.properties.state?.description).toMatch(/get_database/);
  });

  test("a 202 rotation keeps its top-level state and get_database carries measurementStale", async () => {
    await env.cleanup();
    env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage), hosting: {} });
    const { client, use } = await connect("remote");
    const project = await client.createProject();

    const created = await use("create_database", { project_id: project.id });
    expect(created.isError).toBeUndefined();
    expect(created.structuredContent.production).toMatchObject({ state: "ready", convergence: "not_running", measurementStale: true });
    env.appDatabase!.store.recordSize(project.id, "production", Math.ceil(1024 ** 3 * 0.8));
    const runtime = await use("get_runtime_status", { project_id: project.id });
    expect(runtime.isError).toBeUndefined();
    expect(runtime.structuredContent.databases.production).toMatchObject({
      url: expect.stringMatching(/:\*\*\*\*@/),
      quotaWarning: true,
    });

    // The rotation succeeds but production does not adopt the new credential: the API answers 202, and the
    // tool must pass `state: "converging"` through so the agent polls instead of rotating again.
    env.hosting!.supervisor.recycleProduction = async () => ({ ok: false, reason: "closed" });
    const rotated = await use("rotate_database_password", { project_id: project.id, scope: "production" });
    expect(rotated.isError).toBeUndefined();
    expect(rotated.structuredContent.state).toBe("converging");
    expect(rotated.structuredContent.production).toMatchObject({ state: "ready", convergence: "not_running", measurementStale: true });

    const status = await use("get_database", { project_id: project.id });
    expect(status.isError).toBeUndefined();
    expect(status.structuredContent.state).toBeUndefined();
    expect(status.structuredContent.production).toMatchObject({ state: "ready", convergence: "not_running", measurementStale: true });
    expect(JSON.stringify([created, rotated, status])).not.toContain(FAKE_APP_DATABASE_PASSWORD);
  });
});

describe("surfaces", () => {
  test("local exposes the local-path tools and the project token option", async () => {
    const { names, agent } = await connect("local");
    expect(names).toEqual([
      "add_domain", "create_database", "create_preview", "create_project", "delete_preview", "deploy_preview", "get_auth_config", "get_database", "get_domain", "get_domains", "get_logs", "get_releases",
      "get_rollout", "get_runtime_status", "list_env", "publish", "remove_auth_provider", "remove_domain", "restart_preview", "revoke_preview_access", "rollback", "rotate_database_password", "set_auth_enabled",
      "set_auth_provider", "update_env", "upload_artifact", "verify_domain",
    ]);
    const create = (await agent.listTools()).tools.find((t) => t.name === "create_project")!;
    expect(Object.keys((create.inputSchema as { properties: object }).properties)).toEqual(["include_project_token"]);
  });

  test("remote has no local-path tools and create_project cannot return a project token", async () => {
    const { names, agent, use } = await connect("remote");
    expect(names).toEqual([
      "add_domain", "create_database", "create_preview", "create_project", "delete_preview", "get_auth_config", "get_database", "get_domain", "get_domains", "get_guide", "get_logs", "get_releases",
      "get_rollout", "get_runtime_status", "list_env", "publish", "remove_auth_provider", "remove_domain", "restart_preview", "revoke_preview_access", "rollback",
      "rotate_database_password", "set_auth_enabled", "set_auth_provider", "update_env", "verify_domain",
    ]);
    expect(names).not.toContain("upload_artifact");
    expect(names).not.toContain("deploy_preview");
    const create = (await agent.listTools()).tools.find((t) => t.name === "create_project")!;
    expect((create.inputSchema as { properties?: object }).properties ?? {}).toEqual({});
    expect(JSON.stringify(create)).not.toContain("include_project_token");

    // the strict schema rejects the dropped option rather than ignoring it
    const refused = await use("create_project", { include_project_token: true }).catch((e: Error) => e);
    expect(refused instanceof Error || (refused as Result).isError === true).toBe(true);
    const created = await use("create_project", {});
    expect(created.isError).toBeUndefined();
    expect(Object.keys(created.structuredContent).sort()).toEqual(["createdAt", "projectId", "siteUrl"]);
    expect(JSON.stringify(created)).not.toContain("mfk_");
  });

  test("remote get_guide returns the guide and remoteUploads tools are registered", async () => {
    const { z } = await import("zod");
    const extra: ToolDefinition = {
      name: "start_upload",
      title: "Start upload",
      description: "test tool",
      inputSchema: z.strictObject({}),
      outputSchema: { ok: z.boolean() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: async () => ({ ok: true }),
    };
    const { names, use } = await connect("remote", [extra]);
    expect(names).toContain("start_upload");
    expect((await use("get_guide", {})).structuredContent).toEqual({ guide: "GUIDE TEXT" });
    expect((await use("start_upload", {})).structuredContent).toEqual({ ok: true });
  });
});
