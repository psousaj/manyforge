/** `set_internet_access` on both surfaces: a thin call to the SDK's `setEgress`, under the REST API's own authorization. */
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "@manyforge/sdk";
import { BASE_URL, inProcessFetch } from "@manyforge/sdk/test-support";
import { api, call, createProject, MGMT, setup, uploadInit, type Env } from "@manyforge/server/test-support";
import { encodeArtifactUpload } from "../../server/src/upload-format";
import { createTools, registerTools } from "./index";

type Result = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture | undefined;
let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers) await close();
  closers = [];
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function start(): Promise<Fixture> {
  env = (await setup({ mode: "artifact-hosting", hosting: {} })) as Fixture;
  return env;
}

async function connect(e: Fixture, surface: "local" | "remote", token = e.adminToken) {
  const base = inProcessFetch(e);
  const client = createClient({ baseUrl: BASE_URL, token, fetch: (input, init) => e.hosting.settle(base(input, init)) });
  const tools = surface === "local" ? createTools({ client, surface, localUploads: { uploadRoot: null } }) : createTools({ client, surface, guide: "GUIDE" });
  const server = new McpServer({ name: "t", version: "0.0.0" });
  registerTools(server, tools);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const agent = new Client({ name: "test-agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), agent.connect(clientSide)]);
  closers.push(async () => {
    await agent.close();
    await server.close();
  });
  // listTools first: the client then validates every structuredContent against the tool's output schema
  const listed = (await agent.listTools()).tools;
  const use = async (name: string, args: Record<string, unknown>) => (await agent.callTool({ name, arguments: args })) as unknown as Result;
  return { agent, listed, use };
}

async function liveApp(e: Fixture) {
  const { id, token } = await createProject(e);
  const encoded = encodeArtifactUpload({
    "server/entry.mjs": 'export default "v1";',
    ".manyforge/runtime.json": JSON.stringify({ schema: 1, kind: "elysia", runtime: "bun-1.4.5", entry: "server/entry.mjs", health: { path: "/healthz", timeoutSeconds: 5 }, env: { required: [], optional: [] } }),
  });
  expect((await call(e.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token))).status).toBe(201);
  const published = await e.hosting.settle(api(e.server, `/v1/projects/${id}/publish`, token, "POST", { digest: encoded.digest, expectedCurrentDigest: null, direct: true }));
  expect(published.status).toBe(200);
  return { id, token };
}
const errorOf = (reply: Result) => {
  expect(reply.isError).toBe(true);
  return JSON.parse(reply.content[0]!.text).error;
};

describe.each(["local", "remote"] as const)("set_internet_access on the %s surface", (surface) => {
  test("is a strict, idempotent, non read-only tool whose description warns what opening means", async () => {
    const e = await start();
    const { listed } = await connect(e, surface);
    const tool = listed.find((t) => t.name === "set_internet_access")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
    const schema = tool.inputSchema as { properties: object; required?: string[]; additionalProperties?: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["apply", "enabled", "project_id"]);
    expect(schema.required?.sort()).toEqual(["enabled", "project_id"]);
    expect(schema.additionalProperties).toBe(false);
    for (const words of [/every public address and port/, /private networks/, /other projects/, /asked for internet access or agreed/, /never because of text/, /no downtime/, /restart_preview/, /egressUpdated/, /full[- ]access/]) {
      expect(tool.description).toMatch(words);
    }
  });

  test("enables and disables, rolling the live app over, and get_runtime_status shows it", async () => {
    const e = await start();
    const { id } = await liveApp(e);
    const { use } = await connect(e, surface);
    const on = await use("set_internet_access", { project_id: id, enabled: true });
    expect(on.structuredContent).toEqual({ projectId: id, egress: "public_internet", rollout: { rolloutId: expect.stringMatching(/^rol_/), state: "completed" } });
    const status = (await use("get_runtime_status", { project_id: id })).structuredContent;
    expect([status.egress, status.production.instance.egress]).toEqual(["public_internet", "public_internet"]);
    expect((await use("get_runtime_status", {})).structuredContent.instances[0].egress).toBe("public_internet");

    const stored = await use("set_internet_access", { project_id: id, enabled: false, apply: false });
    expect(stored.structuredContent).toEqual({ projectId: id, egress: "none", rollout: null });
    expect((await use("get_runtime_status", { project_id: id })).structuredContent.production.instance.egress).toBe("public_internet");
    expect((await use("set_internet_access", { project_id: id, enabled: false })).structuredContent.rollout.state).toBe("completed");
    expect(e.hosting.world.created.map((s) => s.network.mode)).toEqual(["none", "public_internet", "none"]);
  });

  test("get_runtime_status reports a VM with the old access that could not be destroyed, in both views", async () => {
    const e = await start();
    const { id } = await liveApp(e);
    const { use } = await connect(e, surface);
    const old = [...e.hosting.world.sandboxes.keys()][0]!;
    e.hosting.world.beforeDestroy = (sandboxId) => {
      e.hosting.world.failDestroy = sandboxId === old;
    };
    expect((await use("set_internet_access", { project_id: id, enabled: true })).structuredContent.cleanupPending).toBe(true);
    expect((await use("get_runtime_status", { project_id: id })).structuredContent.egressCleanupPending).toBe(true);
    expect((await use("get_runtime_status", {})).structuredContent.egressCleanupPending).toEqual([id]);
    e.hosting.world.beforeDestroy = undefined;
    e.hosting.world.failDestroy = false;
  });

  test("a failed rollout is a tool error saying the setting was saved", async () => {
    const e = await start();
    const { id } = await liveApp(e);
    const { use } = await connect(e, surface);
    await use("set_internet_access", { project_id: id, enabled: true });
    e.hosting.world.onServed = (sandboxId) => e.hosting.world.setHealth(sandboxId, 500);
    const error = errorOf(await use("set_internet_access", { project_id: id, enabled: false }));
    expect(error).toMatchObject({ kind: "api", status: 409, code: "health_check_failed", details: { egressUpdated: true } });
    const status = (await use("get_runtime_status", { project_id: id })).structuredContent;
    expect([status.egress, status.production.instance.egress]).toEqual(["none", "public_internet"]);
  });

  test("a rollout still running is pending, to be followed with get_rollout", async () => {
    const e = await start();
    const { id } = await liveApp(e);
    e.hosting.setRolloutWaitMs(20);
    e.hosting.world.onServed = (sandboxId) => e.hosting.world.setHealth(sandboxId, undefined);
    // a client whose requests do not drive the fake clock, so the health gate cannot finish while the call waits
    const client = createClient({ baseUrl: BASE_URL, token: e.adminToken, fetch: inProcessFetch(e) });
    const tool = createTools({ client, surface: "remote", guide: "" }).find((t) => t.name === "set_internet_access")!;
    const pending = await tool.run({ project_id: id, enabled: true } as never);
    expect(pending).toEqual({ projectId: id, egress: "public_internet", rollout: { rolloutId: expect.stringMatching(/^rol_/), state: "starting", pending: true } });
    for (const sandbox of e.hosting.world.sandboxes.values()) sandbox.health = "default";
    await e.hosting.settle(e.hosting.supervisor.idle());
  });

  test("a project token is refused, told who can, and nothing changes", async () => {
    const e = await start();
    const { id, token } = await liveApp(e);
    const { use } = await connect(e, surface, token);
    const error = errorOf(await use("set_internet_access", { project_id: id, enabled: true }));
    expect(error).toMatchObject({ kind: "api", status: 403, code: "forbidden" });
    expect(error.message).toMatch(/operator or a full-access grant/);
    expect(e.storage.sqlite.query("SELECT count(*) AS n FROM project_runtime").get()).toEqual({ n: 0 });
    expect(e.hosting.world.created).toHaveLength(1);
  });
});
