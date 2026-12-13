import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@manyforge/sdk";
import { BASE_URL, inProcessFetch } from "@manyforge/sdk/test-support";
import { setup, type Env } from "@manyforge/server/test-support";
import { createMcpServer } from "./index";

const WWW = "www.cliente.com.br";
const DOMAIN_TOOLS = ["add_domain", "verify_domain", "get_domains", "get_domain", "remove_domain"];

type Result = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
let env: Env;
let mcp: Client;
let projectId: string;
let close: () => Promise<void>;

beforeEach(async () => {
  env = await setup({ domains: {} });
  const sdk = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  projectId = (await sdk.createProject()).id;
  const server = createMcpServer({ client: sdk, uploadRoot: null });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  mcp = new Client({ name: "test-agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
  await mcp.listTools(); // like real clients, validate every success result against its output schema
  close = async () => {
    await mcp.close();
    await server.close();
  };
});
afterEach(async () => {
  await close();
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

const use = async (name: string, args: Record<string, unknown>): Promise<Result> => (await mcp.callTool({ name, arguments: args })) as unknown as Result;
const errorOf = (result: Result): any => {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0]?.text as string).error;
};
const tick = () => void (env.clock.now += 6_000);

describe("catalogue", () => {
  test("the five domain tools exist with output schemas; only remove_domain is destructive, reads are read-only", async () => {
    const { tools } = await mcp.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of DOMAIN_TOOLS) {
      expect(byName[name]?.outputSchema).toBeDefined();
      expect(byName[name]?.description?.length).toBeGreaterThan(60);
    }
    expect(byName.remove_domain?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(byName.remove_domain?.description?.startsWith("DESTRUCTIVE")).toBe(true);
    for (const name of ["add_domain", "verify_domain"]) {
      expect(byName[name]?.annotations).toMatchObject({ destructiveHint: false, readOnlyHint: false });
      expect(byName[name]?.description).not.toContain("DESTRUCTIVE");
    }
    for (const name of ["get_domains", "get_domain"]) expect(byName[name]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    // The guidance an agent needs is in the tool text itself.
    expect(byName.add_domain?.description).toContain("CNAME flattening");
    expect(byName.verify_domain?.description).toContain("until the state is active");
    expect(byName.verify_domain?.description).toContain("Do not tell the customer the domain is live");
  });

  test("schemas are strict: unknown fields, malformed names and wrong types are rejected before anything runs", async () => {
    for (const [name, args] of [
      ["add_domain", { project_id: projectId, hostname: WWW, extra: 1 }],
      ["add_domain", { project_id: projectId }],
      ["add_domain", { project_id: projectId, hostname: "" }],
      ["add_domain", { project_id: projectId, hostname: "a".repeat(254) }],
      ["add_domain", { project_id: projectId, hostname: WWW, primary: "yes" }],
      ["add_domain", { project_id: projectId, hostname: WWW, mode: "proxy" }],
      ["add_domain", { project_id: "bad id", hostname: WWW }],
      ["verify_domain", { project_id: projectId, hostname: "a/b" }],
      ["verify_domain", { project_id: projectId, hostname: "x" }],
      ["get_domain", { project_id: projectId, hostname: "../v1" }],
      ["get_domain", { project_id: projectId, hostname: WWW, force: true }],
      ["get_domains", { project_id: projectId, extra: true }],
      ["remove_domain", { project_id: projectId, hostname: "www.x.com?y=1" }],
    ] as const) {
      const outcome = await use(name, args as unknown as Record<string, unknown>).catch((error: Error) => error);
      expect([name, outcome instanceof Error || (outcome as Result).isError === true]).toEqual([name, true]);
    }
    expect((await use("get_domains", { project_id: projectId })).structuredContent.domains).toEqual([]);
  });
});

describe("the agent flow", () => {
  test("add -> instructions -> verify until active -> list/get -> remove", async () => {
    const added = await use("add_domain", { project_id: projectId, hostname: WWW });
    expect(added.isError).toBeUndefined();
    expect(added.structuredContent).toMatchObject({ projectId, hostname: WWW, state: "pending_verification", primary: true });
    expect(JSON.parse(added.content[0]!.text)).toEqual(added.structuredContent);
    expect(added.structuredContent.dnsInstructions.map((i: any) => i.type)).toEqual(["TXT", "CNAME"]);
    expect(added.structuredContent.url).toBeUndefined();

    const txt = added.structuredContent.dnsInstructions[0].value.replace("mf-verify=", "");
    tick();
    expect((await use("verify_domain", { project_id: projectId, hostname: WWW })).structuredContent.state).toBe("pending_verification"); // not published yet
    env.domains!.verifier.publish(WWW, txt);
    tick();
    expect((await use("verify_domain", { project_id: projectId, hostname: WWW })).structuredContent.state).toBe("verifying");
    env.domains!.provider.set(WWW, "active", "active");
    tick();
    const active = await use("verify_domain", { project_id: projectId, hostname: WWW });
    expect(active.structuredContent).toMatchObject({ state: "active", url: `https://${WWW}/`, projectId });

    expect((await use("get_domain", { project_id: projectId, hostname: WWW })).structuredContent.state).toBe("active");
    const listed = await use("get_domains", { project_id: projectId });
    expect(listed.structuredContent.domains.map((d: any) => d.hostname)).toEqual([WWW]);

    const removed = await use("remove_domain", { project_id: projectId, hostname: "WWW.Cliente.com.br" });
    expect(removed.structuredContent).toEqual({ projectId, hostname: WWW, removed: true });
    expect(errorOf(await use("get_domain", { project_id: projectId, hostname: WWW }))).toMatchObject({ kind: "api", code: "domain_not_found" });
    expect(errorOf(await use("remove_domain", { project_id: projectId, hostname: WWW })).code).toBe("domain_not_found");
  });

  test("server refusals are typed tool errors with the fixed code and nothing from the request", async () => {
    expect(errorOf(await use("add_domain", { project_id: projectId, hostname: "not a host" }))).toMatchObject({ kind: "api", code: "invalid_hostname", status: 422 });
    expect(errorOf(await use("add_domain", { project_id: projectId, hostname: "forge-sites.example" }))).toMatchObject({ code: "reserved_hostname" });
    await use("add_domain", { project_id: projectId, hostname: WWW });
    expect(errorOf(await use("add_domain", { project_id: projectId, hostname: "loja.cliente.com.br", primary: true })).code).toBe("primary_exists");
    const text = JSON.stringify(await use("add_domain", { project_id: projectId, hostname: "evil<>.example.com" }));
    expect(text).not.toContain("evil<>");
  });

  test("a failed domain reports its reason and no DNS records", async () => {
    const sdk = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
    const other = (await sdk.createProject()).id;
    await use("add_domain", { project_id: projectId, hostname: WWW });
    const theirs = await use("add_domain", { project_id: other, hostname: WWW });
    env.domains!.verifier.publish(WWW, theirs.structuredContent.dnsInstructions[0].value.replace("mf-verify=", ""));
    tick();
    await use("verify_domain", { project_id: other, hostname: WWW });
    const lost = await use("get_domain", { project_id: projectId, hostname: WWW });
    expect(lost.structuredContent).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere", dnsInstructions: [] });
  });
});
