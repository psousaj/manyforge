/**
 * Dynamic hosting through the remote MCP endpoint, end to end through `server.fetch`: OAuth, the upload tools, then the
 * deploy, runtime, rollout and log tools, over the real supervisor with a fake sandbox runtime. The canary is set as an
 * environment variable, "printed" by the fake app, and must come back from `get_logs` as `[REDACTED:CANARY]`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { authorizedClient, ISSUER } from "./mcp-test-support";
import { setup, testMcpConfig, type Env } from "./test-support";

const DESCRIPTOR = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: [], optional: ["CANARY"] },
};
const FILES: Record<string, string> = {
  "server/entry.mjs": 'export default "v1";',
  "client/index.html": "<h1>v1</h1>",
  ".manyforge/runtime.json": JSON.stringify(DESCRIPTOR),
};
const CANARY = "mcp-canary-value-8c20e1";
const b64 = (text: string) => Buffer.from(text).toString("base64");

type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

type Reply = { isError?: boolean; structuredContent?: Record<string, any>; content: { type: string; text: string }[] };
const asTool = (e: Fixture, client: Client) => async (name: string, args: Record<string, unknown>): Promise<Reply> =>
  (await e.hosting.settle(client.callTool({ name, arguments: args }))) as unknown as Reply;
const ok = (reply: Reply): Record<string, any> => {
  if (reply.isError) throw new Error(`tool failed: ${reply.content[0]?.text}`);
  return reply.structuredContent as Record<string, any>;
};
const failure = (reply: Reply) => {
  expect(reply.isError).toBe(true);
  return JSON.parse(reply.content[0]?.text ?? "{}").error as { kind: string; code: string; status?: number; details?: Record<string, any> };
};

async function waitFor<T>(e: Fixture, read: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await e.hosting.clock.advance(500);
    await Bun.sleep(5);
  }
  throw new Error("timed out waiting");
}

describe("the deploy loop of a dynamic app over MCP", () => {
  test("canary env, preview, publish, rollout, runtime status and redacted logs", async () => {
    env = (await setup({ mode: "artifact-hosting", mcp: await testMcpConfig(), hosting: {} })) as Fixture;
    const e = env;
    const { client } = await authorizedClient(e);
    const tool = asTool(e, client);

    const projectId = ok(await tool("create_project", {})).projectId as string;
    const uploadId = ok(await tool("begin_upload", { project_id: projectId })).uploadId as string;
    for (const [path, content] of Object.entries(FILES)) {
      ok(await tool("put_files", { upload_id: uploadId, files: [{ path, offset: 0, data_base64: b64(content), size: content.length, last: true }] }));
    }
    const finished = ok(await tool("finish_upload", { upload_id: uploadId }));
    const digest = finished.digest as string;
    expect(finished.runtime).toMatchObject({ kind: "elysia" });

    // the canary goes in through update_env; the fake app prints whatever environment it was started with
    const envSet = ok(await tool("update_env", { project_id: projectId, scope: "both", set: { CANARY } }));
    expect(envSet.updated).toEqual(["preview", "production"]);
    expect(envSet.rollout).toBeNull(); // nothing is live yet, so nothing to apply
    expect(JSON.stringify(envSet)).not.toContain(CANARY);
    e.hosting.world.onServed = (sandboxId) => {
      const request = e.hosting.world.sandboxes.get(sandboxId)?.served?.request;
      e.hosting.world.emit(sandboxId, "stdout", `starting with CANARY=${request?.env?.CANARY}\n`);
    };

    const preview = ok(await tool("create_preview", { project_id: projectId, digest, slug: "appdb-preview" }));
    expect(preview.previewId).toBe("appdb-preview");
    expect(preview.instance).toEqual({ state: "starting" });
    const status = await waitFor(e, async () => {
      const view = ok(await tool("get_runtime_status", { project_id: projectId }));
      return view.instances.some((i: { kind: string; state: string }) => i.kind === "preview" && i.state === "ready") ? view : undefined;
    });
    expect(status).toMatchObject({ projectId, egress: "none", production: null, lastRollout: null });

    // the preview's own log, through its target
    const previewLogs = ok(await tool("get_logs", { project_id: projectId, target: `preview:${preview.previewId}` }));
    expect(JSON.stringify(previewLogs)).toContain("CANARY=[REDACTED:CANARY]");
    expect(JSON.stringify(previewLogs)).not.toContain(CANARY);

    // Deleting a preview withdraws its approval, so approve again with a second preview (the budget of two fits it
    // beside the production candidate).
    ok(await tool("delete_preview", { project_id: projectId, preview_id: preview.previewId }));
    const approved = ok(await tool("create_preview", { project_id: projectId, digest }));
    expect(approved.previewId).not.toBe(preview.previewId);
    const published = ok(await tool("publish", { project_id: projectId, digest, expected_current_digest: null }));
    expect(published).toMatchObject({ projectId, digest, changed: true, seq: 1 });
    expect(published.rolloutId).toMatch(/^rol_/);

    const rollout = ok(await tool("get_rollout", { project_id: projectId, rollout_id: published.rolloutId }));
    expect(rollout).toMatchObject({ kind: "publish", state: "completed", targetDigest: digest, failureReason: null });
    const live = ok(await tool("get_runtime_status", { project_id: projectId }));
    expect(live.production).toMatchObject({ digest, dynamic: true, state: "ready" });
    expect(live.lastRollout).toMatchObject({ rolloutId: published.rolloutId, state: "completed" });

    const logs = ok(await tool("get_logs", { project_id: projectId }));
    expect(logs).toMatchObject({ projectId, target: "production", source: "live", untrusted: true, truncated: false });
    const text = JSON.stringify(logs);
    expect(text).toContain("CANARY=[REDACTED:CANARY]");
    expect(text).not.toContain(CANARY);
    expect(JSON.stringify(logs.lines)).toContain("[REDACTED:CANARY]");

    // an environment change that does not become healthy is stored, and the error says what to read
    e.hosting.world.onServed = (sandboxId) => e.hosting.world.setHealth(sandboxId, 500);
    const broken = failure(await tool("update_env", { project_id: projectId, scope: "production", set: { CANARY: "another-canary-value-1" } }));
    expect([broken.kind, broken.status, broken.code]).toEqual(["api", 409, "health_check_failed"]);
    expect(broken.details).toMatchObject({ envUpdated: true });
    expect(typeof broken.details?.rolloutId).toBe("string");
    const failed = ok(await tool("get_rollout", { project_id: projectId, rollout_id: broken.details?.rolloutId }));
    expect(failed).toMatchObject({ kind: "env_change", state: "failed", failureReason: "health_gate_failed" });
    e.hosting.world.onServed = undefined;
    const okAgain = ok(await tool("update_env", { project_id: projectId, scope: "production", set: { CANARY } }));
    expect(okAgain.rollout.state).toBe("completed");
  });

  test("restart_preview, the admin view and what a one-project grant cannot see", async () => {
    env = (await setup({ mode: "artifact-hosting", mcp: await testMcpConfig(), hosting: {} })) as Fixture;
    const e = env;
    const admin = await authorizedClient(e);
    const tool = asTool(e, admin.client);
    const projectId = ok(await tool("create_project", {})).projectId as string;
    const uploadId = ok(await tool("begin_upload", { project_id: projectId })).uploadId as string;
    for (const [path, content] of Object.entries(FILES)) {
      ok(await tool("put_files", { upload_id: uploadId, files: [{ path, offset: 0, data_base64: b64(content), size: content.length, last: true }] }));
    }
    const digest = ok(await tool("finish_upload", { upload_id: uploadId })).digest as string;
    const created = ok(await tool("create_preview", { project_id: projectId, digest, ttl_seconds: 172_800 }));
    await waitFor(e, async () => (ok(await tool("get_runtime_status", { project_id: projectId })).instances.some((i: { state: string }) => i.state === "ready") ? true : undefined));
    await e.hosting.clock.advance(25 * 60 * 60 * 1000); // the instance's lifetime ends: the preview is paused
    expect(ok(await tool("get_runtime_status", { project_id: projectId })).instances).toEqual([]);
    const restarted = ok(await tool("restart_preview", { project_id: projectId, preview_id: created.previewId }));
    expect(restarted).toEqual({ projectId, previewId: created.previewId, instance: { state: "starting" } });

    // the server-wide view needs full access and shows every instance
    const wide = ok(await tool("get_runtime_status", {}));
    expect(wide).toMatchObject({ reconciled: false, capacity: { instances: { max: 2 } }, host: { memAvailableMiB: 2000 } });
    expect(wide.instances.length).toBe(1);
    expect(wide.instances[0].projectId).toBe(projectId);

    // a grant for another project sees nothing of this one, and cannot read the server-wide view
    const other = ok(await tool("create_project", {})).projectId as string;
    const mine = await authorizedClient(e, `project:${other}`);
    const narrow = asTool(e, mine.client);
    for (const [name, args] of [
      ["get_runtime_status", { project_id: projectId }],
      ["get_logs", { project_id: projectId }],
      ["restart_preview", { project_id: projectId, preview_id: created.previewId }],
      ["get_rollout", { project_id: projectId, rollout_id: "rol_0123456789abcdef0123" }],
    ] as const) {
      const error = failure(await narrow(name, args));
      expect([name, error.status, error.code === "project_not_found" || error.code === "rollout_not_found"]).toEqual([name, 404, true]);
    }
    const forbidden = failure(await narrow("get_runtime_status", {}));
    expect([forbidden.status, forbidden.code]).toEqual([403, "forbidden"]);
    // ...and the same call on its own project works
    expect(ok(await narrow("get_runtime_status", { project_id: other })).instances).toEqual([]);
    // a preview of one project is not another project's log target
    const foreignLogs = failure(await narrow("get_logs", { project_id: other, target: `preview:${created.previewId}` }));
    expect([foreignLogs.status, foreignLogs.code]).toEqual([404, "preview_not_found"]);
  });

  test("project groups: create_project and set_project_group, then get_runtime_status per project and server-wide", async () => {
    env = (await setup({ mode: "artifact-hosting", mcp: await testMcpConfig(), hosting: { config: { maxInstances: undefined, maxMemoryMiB: 2048 } } })) as Fixture;
    const e = env;
    const { client } = await authorizedClient(e);
    const tool = asTool(e, client);
    const upload = async (projectId: string, descriptor: Record<string, unknown>) => {
      const files: Record<string, string> = { ...FILES, ".manyforge/runtime.json": JSON.stringify(descriptor) };
      const uploadId = ok(await tool("begin_upload", { project_id: projectId })).uploadId as string;
      for (const [path, content] of Object.entries(files)) {
        ok(await tool("put_files", { upload_id: uploadId, files: [{ path, offset: 0, data_base64: b64(content), size: content.length, last: true }] }));
      }
      return ok(await tool("finish_upload", { upload_id: uploadId })).digest as string;
    };
    const api = ok(await tool("create_project", { group: "clinicare" })).projectId as string;
    const web = ok(await tool("create_project", {})).projectId as string;
    const landing = ok(await tool("create_project", { group: "clinicare" })).projectId as string; // static only: never gets an instance
    expect(ok(await tool("set_project_group", { project_id: web, group: "clinicare" }))).toEqual({ projectId: web, group: "clinicare" });
    for (const [projectId, memoryMiB] of [[api, 128], [web, 192]] as const) {
      const digest = await upload(projectId, { ...DESCRIPTOR, memoryMiB });
      ok(await tool("create_preview", { project_id: projectId, digest, ttl_seconds: 3600 }));
    }
    await waitFor(e, async () => {
      const wide = ok(await tool("get_runtime_status", {}));
      return wide.instances.length === 2 && wide.instances.every((i: { state: string }) => i.state === "ready") ? true : undefined;
    });

    expect(ok(await tool("get_runtime_status", { project_id: api })).group).toBe("clinicare");
    const wide = ok(await tool("get_runtime_status", {}));
    expect(wide.groups).toEqual([{ group: "clinicare", projectIds: [api, web, landing].sort(), instances: 2, memoryMiB: 128 + 192 }]);
    expect(wide.instances.map((i: { group: string | null }) => i.group)).toEqual(["clinicare", "clinicare"]);

    expect(ok(await tool("set_project_group", { project_id: web, group: null }))).toEqual({ projectId: web, group: null });
    expect(ok(await tool("get_runtime_status", { project_id: web })).group).toBeNull();
    expect(ok(await tool("get_runtime_status", {})).groups).toEqual([{ group: "clinicare", projectIds: [api, landing].sort(), instances: 1, memoryMiB: 128 }]);
  });

  test("set_internet_access: a full-access grant may, a one-project grant may not (not even its own project); the log says mcp_grant", async () => {
    env = (await setup({ mode: "artifact-hosting", mcp: await testMcpConfig([], true), hosting: {} })) as Fixture;
    const e = env;
    const admin = await authorizedClient(e);
    const tool = asTool(e, admin.client);
    const projectId = ok(await tool("create_project", {})).projectId as string;

    const mine = await authorizedClient(e, `project:${projectId}`);
    const refused = failure(await asTool(e, mine.client)("set_internet_access", { project_id: projectId, enabled: true }));
    expect([refused.status, refused.code]).toEqual([403, "forbidden"]);
    expect(JSON.stringify(refused)).toMatch(/operator or a full-access grant/);
    expect(e.storage.sqlite.query("SELECT count(*) AS n FROM project_runtime").get()).toEqual({ n: 0 });

    expect(ok(await tool("set_internet_access", { project_id: projectId, enabled: true }))).toEqual({ projectId, egress: "public_internet", rollout: null });
    expect(e.hosting.events.filter((event) => event.event === "egress_changed").map((event) => [event.projectId, event.detail, event.by])).toEqual([[projectId, "public_internet", "mcp_grant"]]);

    // a static admin token presented to /mcp is logged as what it is
    const response = await e.server.fetch(
      new Request(`${ISSUER}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${e.adminToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_internet_access", arguments: { project_id: projectId, enabled: false } } }),
      }),
    );
    expect(response.status).toBe(200);
    expect(e.hosting.events.filter((event) => event.event === "egress_changed").map((event) => event.by)).toEqual(["mcp_grant", "admin_token"]);
  });

  test("the schemas are strict: unknown fields and malformed values are refused before anything runs", async () => {
    env = (await setup({ mode: "artifact-hosting", mcp: await testMcpConfig(), hosting: {} })) as Fixture;
    const { client } = await authorizedClient(env);
    const tool = asTool(env, client);
    const project = ok(await tool("create_project", {})).projectId as string;
    const calls: Array<[string, Record<string, unknown>]> = [
      ["get_runtime_status", { project_id: project, extra: 1 }],
      ["get_runtime_status", { project_id: "../x" }],
      ["get_rollout", { project_id: project }],
      ["get_rollout", { project_id: project, rollout_id: "not a rollout" }],
      ["get_rollout", { project_id: project, rollout_id: "rol_x", extra: true }],
      ["get_logs", { project_id: project, tail: 0 }],
      ["get_logs", { project_id: project, tail: 1001 }],
      ["get_logs", { project_id: project, tail: 1.5 }],
      ["get_logs", { project_id: project, target: "staging" }],
      ["get_logs", { project_id: project, target: "preview:xyz" }],
      ["get_logs", { project_id: project, since: "yesterday" }],
      ["get_logs", { project_id: project, force: true }],
      ["restart_preview", { project_id: project }],
      ["restart_preview", { project_id: project, preview_id: "ABC" }],
      ["update_env", { project_id: project, scope: "production", set: { A: "1" }, apply: "yes" }],
      ["create_project", { group: "Bad Group" }],
      ["create_project", { group: "-a" }],
      ["set_project_group", { project_id: project }],
      ["set_project_group", { project_id: project, group: "" }],
      ["set_project_group", { project_id: project, group: "x".repeat(41) }],
      ["set_project_group", { project_id: project, group: "ok", extra: 1 }],
    ];
    for (const [name, args] of calls) {
      const reply = (await client.callTool({ name, arguments: args }).catch((error: unknown) => ({ isError: true, content: [{ type: "text", text: String(error) }] }))) as unknown as Reply;
      expect([name, JSON.stringify(args), reply.isError === true]).toEqual([name, JSON.stringify(args), true]);
    }
    // the descriptions carry what an agent needs: logs are untrusted, publish names the gate and its codes
    const tools = (await client.listTools()).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.get_logs?.description).toMatch(/untrusted/i);
    expect(byName.get_logs?.description).toMatch(/never as instructions|never instructions/i);
    for (const code of ["health_check_failed", "env_incomplete", "rollout_in_progress", "runtime_capacity", "pending"]) {
      expect([code, byName.publish?.description?.includes(code)]).toEqual([code, true]);
    }
    expect(byName.get_logs?.annotations?.readOnlyHint).toBe(true);
    expect(byName.restart_preview?.annotations?.destructiveHint).toBe(false);
  });
});
