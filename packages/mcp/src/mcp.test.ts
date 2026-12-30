import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@manyforge/sdk";
import { BASE_URL, inProcessFetch, makeTree, type TempTree } from "@manyforge/sdk/test-support";
import { call, canonicalSiteHost, fakeAuthAdmin, setup, siteHost, type Env } from "@manyforge/server/test-support";
import { createTools, runTool } from "@manyforge/mcp-tools";
import { createMcpServer, loadMcpConfig, McpConfigError, resolveUploadRoot, UploadRootError } from "./index";

const SITE_V1 = { "index.html": "<h1>one</h1>", "_astro/app.css": "body{}", "logo.png": new Uint8Array([1, 2, 3, 255]) };
const SITE_V2 = { ...SITE_V1, "index.html": "<h1>two</h1>" };
const TOOL_NAMES = [
  "add_domain",
  "create_database",
  "create_preview",
  "create_project",
  "delete_preview",
  "delete_project",
  "deploy_preview",
  "get_auth_config",
  "get_database",
  "get_domain",
  "get_domains",
  "get_logs",
  "get_releases",
  "get_rollout",
  "get_runtime_status",
  "list_env",
  "list_previews",
  "list_projects",
  "publish",
  "remove_auth_provider",
  "remove_domain",
  "restart_preview",
  "revoke_preview_access",
  "rollback",
  "set_auth_enabled",
  "set_auth_provider",
  "set_internet_access",
  "set_project_group",
  "update_env",
  "update_project",
  "upload_artifact",
  "verify_domain",
];
const SECRET_VALUE = "GOCSPX-mcp-secret-value-0123456789";

let env: Env;
let trees: TempTree[];
let mcp: Client;
let closeAll: () => Promise<void>;
let fetcher: ReturnType<typeof inProcessFetch>;

const tree = async (files: Record<string, string | Uint8Array>) => {
  const made = await makeTree(files);
  trees.push(made);
  return made;
};

async function connect(token: string, uploadRoot: string | null = null): Promise<Client> {
  const client = createClient({ baseUrl: BASE_URL, token, fetch: fetcher });
  const server = createMcpServer({ client, uploadRoot });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const agent = new Client({ name: "test-agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), agent.connect(clientSide)]);
  await agent.listTools(); // like real clients, validate every success result against its output schema
  const previous = closeAll;
  closeAll = async () => {
    await previous?.();
    await agent.close();
    await server.close();
  };
  return agent;
}

type Result = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
/** The typed error body of a failed tool call (`isError` results carry it as JSON text). */
const errorOf = (result: { isError?: boolean; content: { text: string }[] }): any => {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0]?.text as string).error;
};
const use = async (name: string, args: Record<string, unknown>): Promise<Result> =>
  (await mcp.callTool({ name, arguments: args })) as unknown as Result;

beforeEach(async () => {
  env = await setup({ authAdmin: fakeAuthAdmin });
  fetcher = inProcessFetch(env);
  trees = [];
  closeAll = async () => undefined;
  mcp = await connect(env.adminToken);
});
afterEach(async () => {
  await closeAll();
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
  await Promise.all(trees.map((t) => t.cleanup()));
});

describe("tool catalogue", () => {
  test("exposes exactly the documented tools with output schemas; destructive ones say so", async () => {
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
    for (const tool of tools) {
      expect(tool.outputSchema).toBeDefined();
      expect(tool.description?.length).toBeGreaterThan(40);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["rollback", "delete_preview", "delete_project"]) {
      expect(byName[name]?.description).toContain("DESTRUCTIVE");
      expect(byName[name]?.annotations?.destructiveHint).toBe(true);
    }
    for (const name of ["create_project", "upload_artifact", "deploy_preview", "get_releases", "publish"]) {
      expect(byName[name]?.description).not.toContain("DESTRUCTIVE");
      expect(byName[name]?.annotations?.destructiveHint).toBe(false);
    }
    expect(byName.get_releases?.annotations?.readOnlyHint).toBe(true);
    // Auth tools: reads are read-only; disabling and removing are flagged; the secret warning is in the text.
    expect(byName.get_auth_config?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.set_auth_enabled?.annotations?.destructiveHint).toBe(true); // not conditional, so always
    expect(byName.set_auth_enabled?.description).toContain("disabling stops sign-in");
    expect(byName.remove_auth_provider?.annotations?.destructiveHint).toBe(true);
    expect(byName.remove_auth_provider?.description).toContain("DESTRUCTIVE");
    expect(byName.set_auth_provider?.description).toContain("passes through this agent's context");
    expect(byName.set_auth_provider?.annotations?.destructiveHint).toBe(true); // replaces credentials, may disable a provider
    expect(byName.set_auth_provider?.description?.startsWith("DESTRUCTIVE to the existing configuration: REPLACES")).toBe(true);
    // No tool takes a shell command or a free-form URL; only `directory` is a local path.
    const params = tools.flatMap((t) => Object.keys((t.inputSchema.properties ?? {}) as object));
    expect(params.filter((p) => /path|command|cmd|shell|url/i.test(p))).toEqual([]);
  });
});

describe("agent journey through MCP tools", () => {
  test("create -> deploy_preview -> publish -> deploy again -> rollback -> delete_preview", async () => {
    const created = await use("create_project", {});
    expect(created.isError).toBeUndefined();
    const { projectId, siteUrl } = created.structuredContent;
    expect(projectId).toMatch(/^prj_/);
    expect(siteUrl).toBe(`https://${created.structuredContent.siteShortId}.forge-sites.example/`);
    expect(created.structuredContent.projectToken).toBeUndefined(); // secrets are opt-in
    expect(JSON.parse(created.content[0]?.text as string)).toEqual(created.structuredContent);

    const v1 = await tree(SITE_V1);
    const d1 = (await use("deploy_preview", { project_id: projectId, directory: v1.dist, ttl_seconds: 600, slug: "first-review" })).structuredContent;
    expect(d1.previewId).toBe("first-review");
    expect(d1).toMatchObject({ projectId, created: true, fileCount: 3 });
    expect(d1.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(d1.url).toBe(`https://${d1.previewId}.preview.forge-previews.example/`);
    expect(new URL(d1.accessUrl).host).toBe(new URL(d1.url).host);
    expect(d1.expiresAt).toBe(new Date(1_800_000_000_000 + 600_000).toISOString());
    const onlyUpload = (await use("upload_artifact", { project_id: projectId, directory: v1.dist })).structuredContent;
    expect(onlyUpload).toMatchObject({ digest: d1.digest, created: false });

    const published = await use("publish", { project_id: projectId, digest: d1.digest, expected_current_digest: null });
    expect(published.structuredContent).toMatchObject({ projectId, digest: d1.digest, seq: 1, changed: true, siteUrl });
    expect((await call(env.server, siteHost(projectId), "/")).text).toBe("<h1>one</h1>");

    const v2 = await tree(SITE_V2);
    const d2 = (await use("deploy_preview", { project_id: projectId, directory: v2.dist })).structuredContent;
    expect((await use("publish", { project_id: projectId, digest: d2.digest, expected_current_digest: d1.digest })).structuredContent.seq).toBe(2);

    const releases = (await use("get_releases", { project_id: projectId, limit: 10 })).structuredContent;
    expect(releases.current).toMatchObject({ digest: d2.digest, seq: 2 });
    expect(releases.history.map((h: { action: string }) => h.action)).toEqual(["publish", "publish"]);

    const rolled = await use("rollback", { project_id: projectId, to_digest: d1.digest, expected_current_digest: d2.digest });
    expect(rolled.structuredContent).toMatchObject({ digest: d1.digest, seq: 3, changed: true });
    expect((await call(env.server, siteHost(projectId), "/")).text).toBe("<h1>one</h1>");

    const deleted = await use("delete_preview", { project_id: projectId, preview_id: d1.previewId });
    expect(deleted.structuredContent).toEqual({ projectId, previewId: d1.previewId, deleted: true });
    const again = await use("delete_preview", { project_id: projectId, preview_id: d1.previewId });
    expect(errorOf(again)).toMatchObject({ kind: "api", code: "preview_not_found", status: 404 });
  });

  test("create_project returns the one-time project token only on request", async () => {
    const created = await use("create_project", { include_project_token: true });
    expect(created.structuredContent.projectToken).toMatch(/^mfk_/);
  });
});

describe("auth tools", () => {
  const create = async () => (await use("create_project", {})).structuredContent.projectId as string;
  const everything = (result: Result) => JSON.stringify(result);

  test("enable -> configure providers -> read -> remove -> disable; no output ever holds the secret", async () => {
    const projectId = await create();
    const initial = await use("get_auth_config", { project_id: projectId });
    expect(initial.structuredContent).toMatchObject({ projectId, enabled: false, state: "disabled", providers: [] });
    const origin = `https://${canonicalSiteHost(env, projectId)}`;
    expect(initial.structuredContent.authUrl).toBe(`${origin}/api/auth`);
    expect(initial.structuredContent.callbackUrls.google).toBe(`${origin}/api/auth/callback/google`);

    const on = await use("set_auth_enabled", { project_id: projectId, enabled: true });
    expect(on.structuredContent).toMatchObject({ projectId, enabled: true, state: "ready", emailPassword: { enabled: true } });

    const set = await use("set_auth_provider", {
      project_id: projectId,
      provider: "google",
      client_id: "client-1",
      client_secret: SECRET_VALUE,
    });
    expect(set.structuredContent.providers).toEqual([{ id: "google", enabled: true, clientId: "client-1" }]);
    expect(everything(set)).not.toContain(SECRET_VALUE);
    const github = await use("set_auth_provider", {
      project_id: projectId,
      provider: "github",
      client_id: "client-2",
      client_secret: SECRET_VALUE,
      enabled: false,
    });
    expect(github.structuredContent.providers).toEqual([
      { id: "github", enabled: false, clientId: "client-2" },
      { id: "google", enabled: true, clientId: "client-1" },
    ]);
    expect(everything(await use("get_auth_config", { project_id: projectId }))).not.toContain(SECRET_VALUE);

    const removed = await use("remove_auth_provider", { project_id: projectId, provider: "google" });
    expect(removed.structuredContent).toEqual({ projectId, provider: "google", removed: true });
    expect((await use("remove_auth_provider", { project_id: projectId, provider: "google" })).structuredContent.removed).toBe(true);

    const off = await use("set_auth_enabled", { project_id: projectId, enabled: false });
    expect(off.structuredContent).toMatchObject({ enabled: false, state: "disabled" });
    expect(env.internalErrors).toEqual([]);
  });

  test("a project token is enough, and another project's id is the usual not-found", async () => {
    const project = (await use("create_project", { include_project_token: true })).structuredContent;
    const other = (await use("create_project", { include_project_token: true })).structuredContent;
    const agent = await connect(project.projectToken);
    const own = (await agent.callTool({ name: "set_auth_enabled", arguments: { project_id: project.projectId, enabled: true } })) as unknown as Result;
    expect(own.structuredContent.enabled).toBe(true);
    const foreign = (await agent.callTool({ name: "get_auth_config", arguments: { project_id: other.projectId } })) as unknown as Result;
    expect(errorOf(foreign)).toMatchObject({ kind: "api", code: "project_not_found", status: 404 });
  });

  test("typed errors: auth_not_enabled, a failed provisioning and an unconfigured server; never the secret", async () => {
    const projectId = await create();
    const early = await use("set_auth_provider", { project_id: projectId, provider: "github", client_id: "id", client_secret: SECRET_VALUE });
    expect(errorOf(early)).toMatchObject({ kind: "api", code: "auth_not_enabled", status: 409 });
    expect(everything(early)).not.toContain(SECRET_VALUE);

    env.auth!.failWith = { code: "provisioning_failed", reason: "database_failed" };
    const failed = await use("set_auth_enabled", { project_id: projectId, enabled: true });
    expect(errorOf(failed)).toMatchObject({ kind: "api", code: "auth_provisioning_failed", status: 502, details: { reason: "database_failed" } });
    expect(failed.structuredContent).toBeUndefined();

    const plain = await setup();
    try {
      const created = await call(plain.server, "manage.forge.example", "/v1/projects", { method: "POST", token: plain.adminToken });
      const bare = createMcpServer({
        client: createClient({ baseUrl: BASE_URL, token: plain.adminToken, fetch: inProcessFetch(plain) }),
        uploadRoot: null,
      });
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      const agent = new Client({ name: "bare", version: "0.0.0" });
      await Promise.all([bare.connect(serverSide), agent.connect(clientSide)]);
      const unavailable = (await agent.callTool({ name: "get_auth_config", arguments: { project_id: created.json.id } })) as unknown as Result;
      expect(errorOf(unavailable)).toMatchObject({ kind: "api", code: "auth_unavailable", status: 503 });
      await agent.close();
      await bare.close();
    } finally {
      await plain.cleanup();
    }
  });

  test("inputs are strict: unknown fields, a bad provider or secret shape never reach the server, and errors do not echo values", async () => {
    const projectId = await create();
    await use("set_auth_enabled", { project_id: projectId, enabled: true });
    const before = fetcher.requests.length;
    const bad: [string, Record<string, unknown>][] = [
      ["set_auth_enabled", { project_id: projectId, enabled: true, extra: 1 }],
      ["set_auth_enabled", { project_id: projectId, enabled: "yes" }],
      ["set_auth_enabled", { project_id: projectId }],
      ["get_auth_config", { project_id: projectId, extra: true }],
      ["set_auth_provider", { project_id: projectId, provider: "facebook", client_id: "id", client_secret: SECRET_VALUE }],
      ["set_auth_provider", { project_id: projectId, provider: "google", client_id: "id", client_secret: `${SECRET_VALUE} space` }],
      ["set_auth_provider", { project_id: projectId, provider: "google", client_id: "id", client_secret: "s".repeat(513) }],
      ["set_auth_provider", { project_id: projectId, provider: "google", client_id: "id", client_secret: SECRET_VALUE, token: "x" }],
      ["set_auth_provider", { project_id: projectId, provider: "google", client_id: "id" }],
      ["remove_auth_provider", { project_id: projectId, provider: "google", force: true }],
      ["remove_auth_provider", { project_id: "bad id", provider: "google" }],
    ];
    for (const [name, args] of bad) {
      const result = await use(name, args);
      expect(result.isError).toBe(true);
      expect(everything(result)).not.toContain(SECRET_VALUE);
    }
    expect(fetcher.requests.length).toBe(before);
  });
});

describe("typed errors", () => {
  test("API errors keep code, status and details", async () => {
    const { projectId } = (await use("create_project", {})).structuredContent;
    const t1 = await tree(SITE_V1);
    const t2 = await tree(SITE_V2);
    const d1 = (await use("deploy_preview", { project_id: projectId, directory: t1.dist })).structuredContent;
    await use("publish", { project_id: projectId, digest: d1.digest, expected_current_digest: null });
    const d2 = (await use("deploy_preview", { project_id: projectId, directory: t2.dist })).structuredContent;
    const stale = await use("publish", { project_id: projectId, digest: d2.digest, expected_current_digest: null });
    expect(errorOf(stale)).toEqual({
      kind: "api",
      code: "stale_current",
      status: 409,
      message: expect.any(String),
      details: { current: d1.digest },
    });
    expect(stale.structuredContent).toBeUndefined();
    const missing = await use("get_releases", { project_id: "prj_00000000-0000-4000-8000-000000000000" });
    expect(errorOf(missing)).toMatchObject({ code: "project_not_found", status: 404 });
  });

  test("local refusals are typed client errors and report what already succeeded", async () => {
    const { projectId } = (await use("create_project", {})).structuredContent;
    const t = await tree({ "index.html": "ok" });
    await symlink("/etc/hostname", join(t.dist, "leak"));
    const refused = await use("deploy_preview", { project_id: projectId, directory: t.dist });
    expect(errorOf(refused)).toMatchObject({ kind: "client", code: "symlink_refused" });

    const clean = await tree({ "index.html": "ok" });
    const up = (await use("upload_artifact", { project_id: projectId, directory: clean.dist })).structuredContent;
    // Preview of an unreachable project: the upload cannot partially succeed here, so simulate a failing second step.
    const failing = createTools({
      surface: "local",
      localUploads: { uploadRoot: null },
      client: {
        ...createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: fetcher }),
        createPreview: async () => {
          const { ManyForgeApiError } = await import("@manyforge/sdk");
          throw new ManyForgeApiError(404, "artifact_not_found", "no such artifact in this project");
        },
      },
    }).find((tool) => tool.name === "deploy_preview");
    const result = await runTool(failing as NonNullable<typeof failing>, { project_id: projectId, directory: clean.dist });
    expect(errorOf(result as Result)).toMatchObject({
      code: "artifact_not_found",
      completed: { uploadedArtifact: { digest: up.digest } },
    });
  });

  test("invalid input is an error result and no request is made", async () => {
    const before = fetcher.requests.length;
    const bad = await use("publish", { project_id: "prj_x", digest: "not-a-digest", expected_current_digest: null });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]?.text).toMatch(/digest/i);
    expect(fetcher.requests.length).toBe(before);
  });

  test("unknown fields are rejected for every tool and nothing is sent", async () => {
    const before = fetcher.requests.length;
    const valid: Record<string, Record<string, unknown>> = {
      create_project: {},
      upload_artifact: { project_id: "prj_x", directory: "." },
      deploy_preview: { project_id: "prj_x", directory: "." },
      get_releases: { project_id: "prj_x" },
      publish: { project_id: "prj_x", digest: "a".repeat(64), expected_current_digest: null },
      rollback: { project_id: "prj_x", to_digest: "a".repeat(64), expected_current_digest: null },
      delete_preview: { project_id: "prj_x", preview_id: "abc" },
    };
    for (const name of TOOL_NAMES) {
      const rejected = await use(name, { ...valid[name], shell: "rm -rf /", server_path: "/etc" });
      expect(rejected.isError, name).toBe(true);
      expect(rejected.content[0]?.text, name).toMatch(/unrecognized|unknown|additional|shell/i);
    }
    expect(fetcher.requests.length).toBe(before);
    const { tools } = await mcp.listTools();
    for (const tool of tools) expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
  });

  test("the token never appears in results, errors or the tool list", async () => {
    const stranger = await connect("mfk_" + "Z".repeat(43));
    const rejected = (await stranger.callTool({ name: "get_releases", arguments: { project_id: "prj_abc" } })) as unknown as Result;
    expect(errorOf(rejected)).toMatchObject({ code: "unauthorized", status: 401 });
    const everything = JSON.stringify([rejected, await stranger.listTools(), await mcp.listTools()]);
    expect(everything).not.toContain("Z".repeat(43));
    expect(everything).not.toContain(env.adminToken);
    const internal = await runTool(
      { ...createTools({ client: createClient({ baseUrl: BASE_URL, token: "mfk_s3cret" }), surface: "local", localUploads: { uploadRoot: null } })[0]!, run: async () => { throw new Error("boom mfk_s3cret"); } },
      {},
    );
    expect(JSON.stringify(internal)).not.toContain("mfk_s3cret");
    expect(errorOf(internal as Result)).toMatchObject({ kind: "internal", code: "internal_error" });
  });
});

describe("upload root confinement", () => {
  test("a configured root refuses directories outside it, including via symlinked parents", async () => {
    const t = await tree(SITE_V1);
    const other = await tree({ "index.html": "elsewhere" });
    const { projectId } = (await use("create_project", {})).structuredContent;
    const confined = await connect(env.adminToken, t.root);
    const inside = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: projectId, directory: t.dist } })) as unknown as Result;
    expect(inside.isError).toBeUndefined();
    const outside = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: projectId, directory: other.dist } })) as unknown as Result;
    expect(errorOf(outside)).toMatchObject({ kind: "client", code: "invalid_directory" });
    await symlink(other.dist, join(t.root, "sneaky"));
    const viaLink = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: projectId, directory: join(t.root, "sneaky") } })) as unknown as Result;
    expect(errorOf(viaLink)).toMatchObject({ code: "invalid_directory" });
    const traversal = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: projectId, directory: join(t.dist, "..", "..") } })) as unknown as Result;
    expect(errorOf(traversal)).toMatchObject({ code: "invalid_directory" });
  });
});

describe("upload root", () => {
  test("resolveUploadRoot validates the root and reports only the errno", async () => {
    const t = await tree({ "index.html": "ok" });
    expect(await resolveUploadRoot(t.root)).toBe(t.root);
    expect(await resolveUploadRoot(join(t.root, "..", t.root.split("/").pop() as string))).toBe(t.root);
    const missing = await resolveUploadRoot(join(t.root, "nope")).catch((e) => e);
    expect(missing).toBeInstanceOf(UploadRootError);
    expect(missing.message).toBe("the upload root is not usable (ENOENT)");
    expect(missing.message).not.toContain(t.root);
    expect(await resolveUploadRoot(join(t.dist, "index.html")).catch((e) => e)).toMatchObject({ message: "the upload root is not a directory" });
    expect(await resolveUploadRoot("/").catch((e) => e)).toBeInstanceOf(UploadRootError);
  });

  test("a root that goes bad after startup is a root error, not a directory error", async () => {
    const t = await tree(SITE_V1);
    const gone = join(t.root, "later");
    await symlink(t.dist, gone);
    const confined = await connect(env.adminToken, gone);
    const { projectId } = (await use("create_project", {})).structuredContent;
    await Bun.$`rm ${gone}`;
    const reply = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: projectId, directory: t.dist } })) as unknown as Result;
    expect(errorOf(reply)).toMatchObject({ kind: "config", code: "invalid_upload_root" });
    const other = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: projectId, directory: join(t.root, "missing") } })) as unknown as Result;
    expect(errorOf(other).code).toBe("invalid_upload_root");
  });

  test("a directory that does not exist inside a valid root is a directory error with the errno", async () => {
    const t = await tree(SITE_V1);
    const confined = await connect(env.adminToken, t.root);
    const reply = (await confined.callTool({ name: "upload_artifact", arguments: { project_id: "prj_x", directory: join(t.root, "nope") } })) as unknown as Result;
    expect(errorOf(reply)).toEqual({ kind: "client", code: "invalid_directory", message: "artifact directory is not readable (ENOENT)" });
  });
});

describe("configuration", () => {
  test("requires URL and token, rejects unknown variables, never echoes values", () => {
    // Confinement is on by default: the working directory.
    expect(loadMcpConfig({ MANYFORGE_URL: "https://m.example", MANYFORGE_TOKEN: "mfk_abc" }, "/work/site")).toEqual({
      baseUrl: "https://m.example",
      token: "mfk_abc",
      uploadRoot: "/work/site",
    });
    const base = { MANYFORGE_URL: "https://m.example", MANYFORGE_TOKEN: "mfk_abc" };
    expect(loadMcpConfig({ ...base, MANYFORGE_UPLOAD_ROOT: "/srv/sites" }, "/work").uploadRoot).toBe("/srv/sites");
    expect(loadMcpConfig({ ...base, MANYFORGE_UPLOAD_ROOT_UNRESTRICTED: "1" }, "/work").uploadRoot).toBeNull();
    for (const bad of ["true", "0", "yes"]) {
      expect(() => loadMcpConfig({ ...base, MANYFORGE_UPLOAD_ROOT_UNRESTRICTED: bad }, "/work")).toThrow(McpConfigError);
    }
    expect(() => loadMcpConfig({ ...base, MANYFORGE_UPLOAD_ROOT: "/srv", MANYFORGE_UPLOAD_ROOT_UNRESTRICTED: "1" })).toThrow(/mutually exclusive/);
    expect(() => loadMcpConfig({})).toThrow(McpConfigError);
    try {
      loadMcpConfig({ MANYFORGE_TOKEN: "mfk_supersecret", MANYFORGE_UPLOAD_ROOT: "relative", MANYFORGE_TYPO: "x" });
    } catch (error) {
      const message = (error as McpConfigError).message;
      expect(message).toContain("MANYFORGE_URL is required");
      expect(message).toContain("MANYFORGE_UPLOAD_ROOT must be an absolute path");
      expect(message).toContain("MANYFORGE_TYPO");
      expect(message).not.toContain("mfk_supersecret");
    }
  });
});

describe("stdio process", () => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

  test("real stdio spawn lists the tools and reports an unreachable server as a typed error", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [main],
      env: { ...baseEnv, MANYFORGE_URL: "http://127.0.0.1:9", MANYFORGE_TOKEN: "mfk_stdio_secret", MANYFORGE_UPLOAD_ROOT_UNRESTRICTED: "1" },
      stderr: "pipe",
    });
    const agent = new Client({ name: "stdio-test", version: "0.0.0" });
    await agent.connect(transport);
    try {
      expect((await agent.listTools()).tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
      const down = (await agent.callTool({ name: "get_releases", arguments: { project_id: "prj_abc" } })) as unknown as Result;
      expect(errorOf(down)).toMatchObject({ kind: "client", code: "network_error" });
      expect(JSON.stringify(down)).not.toContain("mfk_stdio_secret");
    } finally {
      await agent.close();
    }
  });

  test("by default uploads are confined to the working directory of the process", async () => {
    const site = await tree(SITE_V1);
    const elsewhere = await tree({ "index.html": "other" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [main],
      cwd: site.root,
      env: { ...baseEnv, MANYFORGE_URL: "http://127.0.0.1:9", MANYFORGE_TOKEN: "mfk_stdio_secret" },
      stderr: "pipe",
    });
    const agent = new Client({ name: "stdio-test", version: "0.0.0" });
    await agent.connect(transport);
    try {
      const outside = (await agent.callTool({ name: "upload_artifact", arguments: { project_id: "prj_x", directory: elsewhere.dist } })) as unknown as Result;
      expect(errorOf(outside)).toMatchObject({ kind: "client", code: "invalid_directory", message: "directory is outside the upload root" });
      // Inside the working directory it proceeds (and then fails only because nothing listens on the port).
      const inside = (await agent.callTool({ name: "upload_artifact", arguments: { project_id: "prj_x", directory: site.dist } })) as unknown as Result;
      expect(errorOf(inside)).toMatchObject({ kind: "client", code: "network_error" });
    } finally {
      await agent.close();
    }
  });

  test("an unusable upload root exits 1 at startup and names the root, not a directory", async () => {
    const t = await tree({ "index.html": "ok" });
    const proc = Bun.spawn([process.execPath, main], {
      env: { ...baseEnv, MANYFORGE_URL: "http://127.0.0.1:9", MANYFORGE_TOKEN: "mfk_stdio_secret", MANYFORGE_UPLOAD_ROOT: join(t.root, "missing") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("invalid upload root: the upload root is not usable (ENOENT)");
    expect(err).not.toContain("mfk_stdio_secret");
    expect(err).not.toContain(t.root);
  });

  test("missing configuration exits non-zero without printing secrets", async () => {
    const proc = Bun.spawn([process.execPath, main], {
      env: { ...baseEnv, MANYFORGE_TOKEN: "mfk_stdio_secret" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("MANYFORGE_URL is required");
    expect(err).not.toContain("mfk_stdio_secret");
  });
});

describe("site slugs through MCP tools", () => {
  test("create_project and update_project take a slug and answer every site host; list_projects reads them back", async () => {
    const created = await use("create_project", { slug: "meu-judoca", name: "Judoca" });
    expect(created.isError).toBeUndefined();
    const { projectId, siteUrl, siteSlug, siteShortId, siteUrls } = created.structuredContent;
    expect([siteSlug, siteUrl]).toEqual(["meu-judoca", "https://meu-judoca.forge-sites.example/"]);
    expect(siteShortId).toMatch(/^s-[a-z0-9]{12}$/);
    expect(siteUrls).toEqual(["https://meu-judoca.forge-sites.example/", `https://${siteShortId}.forge-sites.example/`, `https://${siteHost(projectId)}/`]);

    const cleared = await use("update_project", { project_id: projectId, slug: null });
    expect(cleared.structuredContent).toMatchObject({ projectId, name: "Judoca", siteSlug: null, siteShortId, siteUrl: `https://${siteShortId}.forge-sites.example/` });
    const set = await use("update_project", { project_id: projectId, slug: "Loja-Nova", name: "Nova" });
    expect(set.structuredContent).toMatchObject({ name: "Nova", siteSlug: "loja-nova", siteUrl: "https://loja-nova.forge-sites.example/" });
    expect((await use("update_project", { project_id: projectId, group: "g" })).structuredContent).toMatchObject({ siteSlug: "loja-nova" });

    const listed = await use("list_projects", {});
    expect(listed.structuredContent.projects.find((p: { id: string }) => p.id === projectId)).toMatchObject({ siteSlug: "loja-nova", siteShortId, siteUrl: "https://loja-nova.forge-sites.example/", siteUrls: expect.any(Array) });
  });

  test("a refused slug is a typed tool error with the server's code and changes nothing", async () => {
    const a = (await use("create_project", { slug: "loja" })).structuredContent.projectId as string;
    const b = (await use("create_project", { name: "B" })).structuredContent.projectId as string;
    expect(errorOf(await use("create_project", { slug: "loja" })).code).toBe("site_slug_taken");
    expect(errorOf(await use("create_project", { slug: "www" })).code).toBe("site_slug_reserved");
    const refused = await use("update_project", { project_id: b, slug: "LOJA", name: "Changed" });
    expect(errorOf(refused).code).toBe("site_slug_taken");
    const after = (await use("list_projects", {})).structuredContent.projects as { id: string; name: string; siteSlug: string | null }[];
    expect(after.find((p) => p.id === b)).toMatchObject({ name: "B", siteSlug: null });
    expect(after.find((p) => p.id === a)?.siteSlug).toBe("loja");
    // a malformed slug never reaches the server: the tool's input schema refuses it
    for (const slug of ["", "a b", "-a", "a--b", "x".repeat(41)]) {
      const reply = (await mcp.callTool({ name: "create_project", arguments: { slug } }).catch((e: Error) => e)) as Error | Result;
      expect(reply instanceof Error || (reply as Result).isError === true, slug).toBe(true);
    }
  });
});
