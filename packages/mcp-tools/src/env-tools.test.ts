import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "@manyforge/sdk";
import { BASE_URL, inProcessFetch } from "@manyforge/sdk/test-support";
import { setup, testEnvBox, type Env } from "@manyforge/server/test-support";
import { createTools, registerTools } from "./index";

const CANARY = "CANARY-mcp-env-value-3d7a-do-not-leak";
type Result = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };

let env: Env;
let closers: (() => Promise<void>)[];
beforeEach(async () => {
  env = await setup({ envBox: testEnvBox() });
  closers = [];
});
afterEach(async () => {
  for (const close of closers) await close();
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

async function connect(surface: "local" | "remote", targetEnv: Env = env) {
  const client = createClient({ baseUrl: BASE_URL, token: targetEnv.adminToken, fetch: inProcessFetch(targetEnv) });
  const tools =
    surface === "local"
      ? createTools({ client, surface, localUploads: { uploadRoot: null } })
      : createTools({ client, surface, guide: "GUIDE TEXT", remoteUploads: [] });
  const server = new McpServer({ name: "t", version: "0.0.0" });
  registerTools(server, tools);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const agent = new Client({ name: "test-agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), agent.connect(clientSide)]);
  closers.push(async () => {
    await agent.close();
    await server.close();
  });
  await agent.listTools();
  const use = async (name: string, args: Record<string, unknown>) => (await agent.callTool({ name, arguments: args })) as unknown as Result;
  const projectId = (await use("create_project", {})).structuredContent.projectId as string;
  return { agent, use, projectId };
}
const errorOf = (result: Result) => {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0]?.text as string).error;
};

describe.each(["local", "remote"] as const)("env tools on the %s surface", (surface) => {
  test("list_env is read-only and update_env is marked destructive, with a description that warns about secrets", async () => {
    const { agent } = await connect(surface);
    const tools = (await agent.listTools()).tools;
    const list = tools.find((t) => t.name === "list_env");
    const update = tools.find((t) => t.name === "update_env");
    expect(list?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(update?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const text = update?.description ?? "";
    expect(text).toMatch(/secret/i);
    expect(text).toMatch(/test credentials.*preview|preview.*test credentials/is);
    expect(text).toMatch(/never.*(chat|log)/is);
    expect(text).toMatch(/expected_revision/);
    expect(text).toMatch(/not.*(apply|roll)/i); // stored, not rolled out
    expect(list?.description).toMatch(/values are write-only.*never returned/is);
  });

  test("update_env then list_env: names, revisions and times only; the canary appears nowhere", async () => {
    const { use, projectId } = await connect(surface);
    const updated = await use("update_env", { project_id: projectId, scope: "both", set: { DATABASE_URL: CANARY, SENTRY_DSN: `${CANARY}-2` } });
    expect(updated.structuredContent).toEqual({
      projectId,
      updated: ["preview", "production"],
      scopes: [
        { scope: "preview", revision: 1, updatedAt: expect.any(String), names: ["DATABASE_URL", "SENTRY_DSN"] },
        { scope: "production", revision: 1, updatedAt: expect.any(String), names: ["DATABASE_URL", "SENTRY_DSN"] },
      ],
    });
    const prod = await use("update_env", { project_id: projectId, scope: "production", set: { DATABASE_URL: `${CANARY}-3` }, unset: ["SENTRY_DSN"], expected_revision: 1 });
    expect(prod.structuredContent.scopes[1]).toMatchObject({ revision: 2, names: ["DATABASE_URL"] });
    const listed = await use("list_env", { project_id: projectId });
    expect(listed.structuredContent.scopes.map((s: { scope: string; revision: number }) => [s.scope, s.revision])).toEqual([["preview", 1], ["production", 2]]);
    for (const result of [updated, prod, listed]) expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  test("a conflict and server-side validation errors are typed and carry no value or name", async () => {
    const { use, projectId } = await connect(surface);
    await use("update_env", { project_id: projectId, scope: "production", set: { A: "1" } });
    const conflict = await use("update_env", { project_id: projectId, scope: "production", set: { A: CANARY }, expected_revision: 0 });
    expect(errorOf(conflict)).toMatchObject({ kind: "api", status: 409, code: "env_revision_conflict", details: { scope: "production", current: 1 } });
    const reserved = await use("update_env", { project_id: projectId, scope: "production", set: { PORT: CANARY } });
    expect(errorOf(reserved)).toMatchObject({ kind: "api", status: 422, code: "invalid_env", details: { reason: "reserved-name" } });
    for (const result of [conflict, reserved]) {
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("CANARY");
    }
  });

  test("inputs are strict: bad shapes never reach the server, and rejections do not echo a value", async () => {
    const { use, projectId, agent } = await connect(surface);
    const before = (await use("list_env", { project_id: projectId })).structuredContent.scopes[1].revision;
    const bad: Record<string, unknown>[] = [
      { project_id: projectId, scope: "staging", set: { A: CANARY } },
      { project_id: projectId, scope: "production", set: { lowercase: CANARY } },
      { project_id: projectId, scope: "production", set: { A: 5 } },
      { project_id: projectId, scope: "production", set: { A: CANARY }, extra: CANARY },
      { project_id: projectId, scope: "production", set: { A: CANARY }, expected_revision: -1 },
      { project_id: projectId, scope: "production", set: { A: CANARY }, expected_revision: { production: 1 } },
      { project_id: projectId, scope: "both", set: { A: CANARY }, expected_revision: 1 },
      { project_id: projectId, scope: "production", set: { A: "x".repeat(40_000) + CANARY } },
      { project_id: projectId, scope: "production" },
      { project_id: projectId, set: { A: CANARY } },
      { project_id: "../x", scope: "production", set: { A: CANARY } },
    ];
    for (const args of bad) {
      const outcome = await agent.callTool({ name: "update_env", arguments: args }).then(
        (r) => JSON.stringify(r),
        (e: Error) => `${e.message}`,
      );
      expect(outcome).not.toContain("CANARY");
      const rejected = outcome.includes("isError") || !outcome.startsWith("{");
      expect([JSON.stringify(args).slice(0, 70), rejected]).toEqual([JSON.stringify(args).slice(0, 70), true]);
    }
    expect((await use("list_env", { project_id: projectId })).structuredContent.scopes[1].revision).toBe(before);
    const extra = await agent.callTool({ name: "list_env", arguments: { project_id: projectId, extra: 1 } }).then((r) => JSON.stringify(r), (e: Error) => e.message);
    expect(extra).toMatch(/isError|nrecognized|invalid/i);
  });

  test("an unconfigured server is a typed 503, never a value", async () => {
    const plain = await setup();
    try {
      const { use, projectId } = await connect(surface, plain);
      expect(errorOf(await use("list_env", { project_id: projectId }))).toMatchObject({ kind: "api", status: 503, code: "env_unavailable" });
      const failed = await use("update_env", { project_id: projectId, scope: "production", set: { A: CANARY } });
      expect(errorOf(failed)).toMatchObject({ code: "env_unavailable" });
      expect(JSON.stringify(failed)).not.toContain("CANARY");
    } finally {
      await plain.cleanup();
    }
  });
});
