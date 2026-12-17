/** Project groups through the SDK client: creation with a group, set and clear, reading it back, and tolerance of servers that predate it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setup, type Env } from "@manyforge/server/test-support";
import { createClient, ManyForgeApiError, ManyForgeClientError, type FetchLike, type ManyForgeClient } from "./index";
import { BASE_URL, inProcessFetch } from "./test-support";

const DESCRIPTOR = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: [], optional: [] },
};

type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture;
let admin: ManyForgeClient;
let requests: { method: string; path: string; body: string | undefined; headers: Headers }[];

beforeEach(async () => {
  env = (await setup({ mode: "artifact-hosting", hosting: { config: { maxInstances: undefined, maxMemoryMiB: 2048 } } })) as Fixture;
  requests = [];
  const base = inProcessFetch(env);
  const driven: FetchLike = async (input, init) => {
    requests.push({ method: init?.method ?? "GET", path: new URL(input).pathname, body: typeof init?.body === "string" ? init.body : undefined, headers: new Headers(init?.headers) });
    return env.hosting.settle(base(input, init));
  };
  admin = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: driven });
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("project groups through the SDK", () => {
  test("createProject sends no body without a group (as before) and the group with one", async () => {
    const plain = await admin.createProject();
    expect(plain.group).toBeNull();
    expect(requests.at(-1)).toMatchObject({ method: "POST", path: "/v1/projects", body: undefined });
    expect(requests.at(-1)?.headers.has("content-type")).toBe(false);
    const nulled = await admin.createProject({ group: null });
    expect([nulled.group, requests.at(-1)?.body]).toEqual([null, undefined]);
    const grouped = await admin.createProject({ group: "clinicare" });
    expect(grouped.group).toBe("clinicare");
    expect(requests.at(-1)?.body).toBe(JSON.stringify({ group: "clinicare" }));
    const tokenless = await admin.createProjectWithoutToken({ group: "clinicare" });
    expect(tokenless.group).toBe("clinicare");
    expect((await admin.createProjectWithoutToken()).group).toBeNull();
  });

  test("a malformed group is refused locally, before any request", async () => {
    const before = requests.length;
    for (const bad of ["", "Upper", "-a", "a-", "a_b", "x".repeat(41), "é"]) {
      const error = (await admin.createProject({ group: bad }).catch((e: unknown) => e)) as ManyForgeClientError;
      expect([bad, error instanceof ManyForgeClientError, error.code]).toEqual([bad, true, "invalid_argument"]);
      expect(((await admin.setProjectGroup("prj_00000000-0000-4000-8000-000000000000", bad).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
    }
    expect(requests.length).toBe(before);
  });

  test("setProjectGroup sets, changes and clears; getRuntime reads it; a project token is forbidden", async () => {
    const created = await admin.createProject();
    const agent = createClient({ baseUrl: BASE_URL, token: created.token, fetch: inProcessFetch(env) });
    expect(await admin.setProjectGroup(created.id, "clinicare")).toEqual({ id: created.id, group: "clinicare" });
    expect(requests.at(-1)).toMatchObject({ method: "PATCH", body: JSON.stringify({ group: "clinicare" }) });
    expect((await agent.getRuntime(created.id)).group).toBe("clinicare");
    expect(await admin.setProjectGroup(created.id, "labs")).toEqual({ id: created.id, group: "labs" });
    expect(await admin.setProjectGroup(created.id, null)).toEqual({ id: created.id, group: null });
    expect((await agent.getRuntime(created.id)).group).toBeNull();
    const forbidden = (await agent.setProjectGroup(created.id, "x").catch((e: unknown) => e)) as ManyForgeApiError;
    expect([forbidden.status, forbidden.code]).toEqual([403, "forbidden"]);
    const missing = (await admin.setProjectGroup("prj_00000000-0000-4000-8000-000000000000", "x").catch((e: unknown) => e)) as ManyForgeApiError;
    expect([missing.status, missing.code]).toEqual([404, "project_not_found"]);
  });

  test("getServerRuntime reads each instance's group and the per-group usage", async () => {
    const a = await admin.createProject({ group: "clinicare" });
    const b = await admin.createProject({ group: "clinicare" });
    const free = await admin.createProject();
    for (const [project, memoryMiB] of [[a, 128], [b, 256], [free, 192]] as const) {
      const files = {
        "server/entry.mjs": 'export default "v1";',
        ".manyforge/runtime.json": JSON.stringify({ ...DESCRIPTOR, memoryMiB }),
      };
      const { createHash } = await import("node:crypto");
      const entries = Object.entries(files)
        .map(([path, text]) => ({ path, size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }))
        .sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
      const agent = createClient({ baseUrl: BASE_URL, token: project.token, fetch: inProcessFetch(env) });
      const uploaded = await agent.uploadArtifact(project.id, { version: 1, entries }, files);
      await env.hosting.settle(agent.createPreview(project.id, uploaded.digest, 3600));
    }
    const server = await admin.getServerRuntime();
    expect(server.groups).toEqual([{ group: "clinicare", projectIds: [a.id, b.id].sort(), instances: 2, memoryMiB: 128 + 256 }]);
    expect(server.instances.map((i) => [i.projectId, i.group]).sort()).toEqual([[a.id, "clinicare"], [b.id, "clinicare"], [free.id, null]].sort());
  });

  test("a server that predates groups reads as group null and groups []; a malformed value is invalid_response", async () => {
    const runtime = { egress: "none", production: null, lastRollout: null, instances: [] };
    const old = createClient({ baseUrl: BASE_URL, token: "mfk_x", fetch: async () => json(runtime) });
    expect((await old.getRuntime("prj_00000000-0000-4000-8000-000000000000")).group).toBeNull();
    const server = {
      reconciled: true,
      capacity: { instances: { used: 0, max: null }, memoryMiB: { used: 0, max: 512 } },
      host: { memAvailableMiB: 1, cgroupHeadroomMiB: null, freeDiskBytes: 1 },
      instances: [{ projectId: "p", id: "i", kind: "production", digest: "d", state: "ready", envRevision: 0, recentExits: 0, expiresAt: "t", lastUsedAt: "t" }],
      unfinishedRollouts: [],
    };
    const oldServer = await createClient({ baseUrl: BASE_URL, token: "mfk_x", fetch: async () => json(server) }).getServerRuntime();
    expect([oldServer.groups, oldServer.instances[0]?.group]).toEqual([[], null]);
    for (const [make, call] of [
      [() => ({ ...runtime, group: 5 }), (c: ManyForgeClient) => c.getRuntime("prj_00000000-0000-4000-8000-000000000000")],
      [() => ({ ...server, groups: {} }), (c: ManyForgeClient) => c.getServerRuntime()],
      [() => ({ ...server, groups: [{ group: "g", projectIds: [1], instances: 0, memoryMiB: 0 }] }), (c: ManyForgeClient) => c.getServerRuntime()],
      [() => ({ ...server, groups: [{ group: "g", projectIds: [], instances: 0.5, memoryMiB: 0 }] }), (c: ManyForgeClient) => c.getServerRuntime()],
    ] as const) {
      const c = createClient({ baseUrl: BASE_URL, token: "mfk_x", fetch: async () => json(make()) });
      expect(((await call(c).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_response");
    }
  });
});
