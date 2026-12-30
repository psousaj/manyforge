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
  test.each(["local", "remote"] as const)("database guidance: one database for previews and production, the one-time wipe, no rotation tool (%s)", async (surface) => {
    const { agent } = await connect(surface);
    const tools = (await agent.listTools()).tools;
    expect(tools.some((tool) => /rotat/i.test(tool.name))).toBe(false);
    const create = tools.find((tool) => tool.name === "create_database")!;
    expect(create.description).toMatch(/previews read and write the same data as production/i);
    expect(create.description).toMatch(/FIRST release/);
    expect(create.description).toMatch(/wiped/);
    const publish = tools.find((tool) => tool.name === "publish")!;
    expect(publish.description).toMatch(/FIRST release/);
    expect(publish.description).toMatch(/WIPES the database/);
    expect(publish.description).toMatch(/app_database_reset_failed/);
    const get = tools.find((tool) => tool.name === "get_database")!;
    expect(get.description).toMatch(/measurementStale/);
    expect(get.description).toMatch(/suspended/);
    expect(get.description).not.toMatch(/convergence/);
    const schema = get.outputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties).sort()).toEqual(["production", "projectId"]);
    expect(schema.properties).not.toHaveProperty("preview");
  });

  test("create_database and get_database carry measurementStale and never the password", async () => {
    await env.cleanup();
    env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage), hosting: {} });
    const { client, use } = await connect("remote");
    const project = await client.createProject();

    const created = await use("create_database", { project_id: project.id });
    expect(created.isError).toBeUndefined();
    expect(created.structuredContent.production).toMatchObject({ state: "ready", measurementStale: true });
    expect(created.structuredContent.preview).toBeUndefined();

    const status = await use("get_database", { project_id: project.id });
    expect(status.isError).toBeUndefined();
    expect(status.structuredContent.production).toMatchObject({ state: "ready", measurementStale: true });
    expect(status.structuredContent.production.convergence).toBeUndefined();
    expect(JSON.stringify([created, status])).not.toContain(FAKE_APP_DATABASE_PASSWORD);
  });
});

describe("project groups", () => {
  test.each(["local", "remote"] as const)("create_project takes an optional group and set_project_group changes or clears it (%s)", async (surface) => {
    const { agent, use } = await connect(surface);
    const tools = (await agent.listTools()).tools;
    const setTool = tools.find((t) => t.name === "set_project_group")!;
    expect(setTool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    const schema = setTool.inputSchema as { properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["group", "project_id"]);
    expect(schema.required?.sort()).toEqual(["group", "project_id"]);
    expect(schema.additionalProperties).toBe(false);
    expect(setTool.description).toMatch(/shares no routing/);

    const created = await use("create_project", { group: "clinicare" });
    expect(created.isError).toBeUndefined();
    expect(created.structuredContent.group).toBe("clinicare");
    const projectId = created.structuredContent.projectId as string;
    expect((await use("create_project", {})).structuredContent.group).toBeNull();
    expect((await use("set_project_group", { project_id: projectId, group: "labs" })).structuredContent).toEqual({ projectId, group: "labs" });
    expect((await use("set_project_group", { project_id: projectId, group: null })).structuredContent).toEqual({ projectId, group: null });
    const row = () => (env.storage.sqlite.query("SELECT group_label AS g FROM projects WHERE id = ?").get(projectId) as { g: string | null }).g;
    expect(row()).toBeNull();
    for (const bad of ["Bad", "", "-a", "a-", "x".repeat(41), 7]) {
      const refused = await use("set_project_group", { project_id: projectId, group: bad }).catch((e: Error) => e);
      expect(refused instanceof Error || (refused as Result).isError === true).toBe(true);
    }
    expect(row()).toBeNull();
    const missing = await use("set_project_group", { project_id: "prj_00000000-0000-4000-8000-000000000000", group: "x" });
    expect(JSON.parse(missing.content[0]!.text).error).toMatchObject({ kind: "api", status: 404, code: "project_not_found" });
  });
});

describe("surfaces", () => {
  test("local exposes the local-path tools and the project token option", async () => {
    const { names, agent } = await connect("local");
    expect(names).toEqual([
      "add_domain", "create_database", "create_preview", "create_project", "delete_preview", "delete_project", "deploy_preview", "get_auth_config", "get_database", "get_domain", "get_domains", "get_logs", "get_releases",
      "get_rollout", "get_runtime_status", "list_env", "list_previews", "list_projects", "publish", "remove_auth_provider", "remove_domain", "restart_preview", "revoke_preview_access", "rollback", "set_auth_enabled",
      "set_auth_provider", "set_internet_access", "set_project_group", "update_env", "update_project", "upload_artifact", "verify_domain",
    ]);
    const create = (await agent.listTools()).tools.find((t) => t.name === "create_project")!;
    expect(Object.keys((create.inputSchema as { properties: object }).properties)).toEqual(["include_project_token", "group", "name", "slug"]);
  });

  test("remote has no local-path tools and create_project cannot return a project token", async () => {
    const { names, agent, use } = await connect("remote");
    expect(names).toEqual([
      "add_domain", "create_database", "create_preview", "create_project", "delete_preview", "get_auth_config", "get_database", "get_domain", "get_domains", "get_guide", "get_logs", "get_releases",
      "get_rollout", "get_runtime_status", "list_env", "list_previews", "list_projects", "publish", "remove_auth_provider", "remove_domain", "restart_preview", "revoke_preview_access", "rollback",
      "set_auth_enabled", "set_auth_provider", "set_internet_access", "set_project_group", "update_env", "update_project", "verify_domain",
    ]);
    expect(names).not.toContain("upload_artifact");
    expect(names).not.toContain("deploy_preview");
    const create = (await agent.listTools()).tools.find((t) => t.name === "create_project")!;
    expect(Object.keys((create.inputSchema as { properties?: object }).properties ?? {})).toEqual(["group", "name", "slug"]);
    expect(JSON.stringify(create)).not.toContain("include_project_token");

    // the strict schema rejects the dropped option rather than ignoring it
    const refused = await use("create_project", { include_project_token: true }).catch((e: Error) => e);
    expect(refused instanceof Error || (refused as Result).isError === true).toBe(true);
    const created = await use("create_project", {});
    expect(created.isError).toBeUndefined();
    expect(Object.keys(created.structuredContent).sort()).toEqual(["createdAt", "group", "name", "projectId", "siteShortId", "siteSlug", "siteUrl", "siteUrls"]);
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

describe("delete_project", () => {
  test("is offered on the local surface only, says DESTRUCTIVE and flags it, and requires the confirmation", async () => {
    const local = await connect("local");
    const tool = (await local.agent.listTools()).tools.find((t) => t.name === "delete_project")!;
    expect(tool.description).toMatch(/^DESTRUCTIVE/);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const schema = tool.inputSchema as { required?: string[]; additionalProperties?: boolean };
    expect(schema.required).toEqual(expect.arrayContaining(["project_id", "confirm"]));
    expect(schema.additionalProperties).toBe(false);
    // the remote surface never offers it: its credentials cannot reach operator routes
    const remote = await connect("remote");
    expect(remote.names).not.toContain("delete_project");
  });

  test("deletes with the matching confirmation; a different one is refused and the project stays; a repeat is project_not_found", async () => {
    const { client, use } = await connect("local");
    const project = await client.createProject();
    const other = await client.createProject();

    const refused = await use("delete_project", { project_id: project.id, confirm: other.id });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("confirmation_required");
    const missing = await use("delete_project", { project_id: project.id });
    expect(missing.isError).toBe(true);
    expect((await use("get_releases", { project_id: project.id })).isError).toBeUndefined();

    const done = await use("delete_project", { project_id: project.id, confirm: project.id });
    expect(done.isError).toBeUndefined();
    expect(done.structuredContent).toEqual({ projectId: project.id, deleted: true });
    const again = await use("delete_project", { project_id: project.id, confirm: project.id });
    expect(again.isError).toBe(true);
    expect(again.content[0]?.text).toContain("project_not_found");
    expect((await use("get_releases", { project_id: other.id })).isError).toBeUndefined();
  });
});

describe("cleanupPending and idempotent publish in the tool contract", () => {
  test.each(["local", "remote"] as const)("publish, rollback and update_env declare cleanupPending in their output; publish says the live digest is a no-op (%s)", async (surface) => {
    const { agent } = await connect(surface);
    const tools = (await agent.listTools()).tools;
    const schemaOf = (name: string) => tools.find((t) => t.name === name)!.outputSchema as { properties: Record<string, any> };
    for (const name of ["publish", "rollback"]) expect(schemaOf(name).properties.cleanupPending).toMatchObject({ const: true });
    expect(JSON.stringify(schemaOf("update_env").properties.rollout)).toContain("cleanupPending");
    const publish = tools.find((t) => t.name === "publish")!;
    expect(publish.description).toMatch(/already live succeeds at once with changed: false and rolloutId null/);
    expect(publish.description).toMatch(/cleanupPending: true/);
  });
});
