import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setup, type Env } from "@manyforge/server/test-support";
import { createClient, ManyForgeApiError, ManyForgeClientError, type FetchLike, type ManyForgeClient, type ReleaseChange } from "./index";
import { BASE_URL, inProcessFetch } from "./test-support";

const DESCRIPTOR = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: [], optional: ["GREETING"] },
};
const files = (marker: string): Record<string, string> => ({
  "server/entry.mjs": `export default "${marker}";`,
  ".manyforge/runtime.json": JSON.stringify(DESCRIPTOR),
});
const manifestOf = async (content: Record<string, string>) => {
  const { createHash } = await import("node:crypto");
  const entries = Object.entries(content)
    .map(([path, text]) => ({ path, size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { version: 1 as const, entries };
};

type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture;
let admin: ManyForgeClient;
let agent: ManyForgeClient;
let projectId: string;
let rewrite: ((path: string, json: any) => any) | undefined;

beforeEach(async () => {
  env = (await setup({ mode: "artifact-hosting", hosting: { rolloutWaitMs: 5_000 } })) as Fixture;
  const base = inProcessFetch(env);
  // the fake clock runs while a request is pending, and a test may rewrite an answer to check strict parsing
  const driven: FetchLike = async (input, init) => {
    const response = await env.hosting.settle(base(input, init));
    if (rewrite === undefined || response.status >= 300) return response;
    const body = rewrite(new URL(input).pathname, await response.json());
    return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
  };
  admin = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: driven });
  const created = await admin.createProject();
  projectId = created.id;
  agent = createClient({ baseUrl: BASE_URL, token: created.token, fetch: driven });
  rewrite = undefined;
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

test("an upload of a compiled binary reports its kind", async () => {
  const program = `\x7fELF\x02\x01\x01${"\0".repeat(9)}\x02\0\x3e\0\x01\0\0\0\0\x10\x40\0${"\0".repeat(36)}`;
  const content = {
    server: program,
    ".manyforge/runtime.json": JSON.stringify({ schema: 1, kind: "binary", runtime: "linux-x64-v1", entry: "server", health: { path: "/health" } }),
  };
  const uploaded = await agent.uploadArtifact(projectId, await manifestOf(content), content);
  expect(uploaded.runtime).toEqual({ kind: "binary", runtime: "linux-x64-v1", entry: "server", healthPath: "/health", env: { required: [], optional: [] } });
});

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await env.hosting.clock.advance(500);
    await Bun.sleep(5);
  }
  throw new Error("timed out waiting");
}

async function upload(marker: string) {
  const content = files(marker);
  return (await agent.uploadArtifact(projectId, await manifestOf(content), content)).digest;
}

describe("dynamic hosting through the SDK", () => {
  test("preview with its instance state, restart, deploy, rollout, runtime and logs", async () => {
    const digest = await upload("v1");
    const preview = await agent.createPreview(projectId, digest, 172_800);
    expect(preview.instance).toEqual({ state: "starting" });
    await waitFor(async () => ((await agent.getPreview(projectId, preview.previewId)).instance?.state === "ready" ? true : undefined));
    const got = await agent.getPreview(projectId, preview.previewId);
    expect(Object.keys(got).sort()).toEqual(["accessUrl", "digest", "expiresAt", "instance", "previewId", "url"]);

    env.hosting.world.onServed = (id) => env.hosting.world.emit(id, "stdout", "hello from the app\n");
    await env.hosting.clock.advance(25 * 3600_000);
    expect((await agent.getPreview(projectId, preview.previewId)).instance).toEqual({ state: "paused" });
    expect(await agent.restartPreview(projectId, preview.previewId)).toEqual({ previewId: preview.previewId, instance: { state: "starting" } });
    await waitFor(async () => ((await agent.getPreview(projectId, preview.previewId)).instance?.state === "ready" ? true : undefined));
    await agent.deletePreview(projectId, preview.previewId);

    await agent.createPreview(projectId, digest, 604_800); // the approval a publish needs (the fake clock ran 25 hours ahead of the server clock)
    const published = (await agent.publish(projectId, digest, null)) as ReleaseChange;
    expect(published).toMatchObject({ digest, changed: true, seq: 1 });
    expect(published.rolloutId).toMatch(/^rol_/);
    const rollout = await agent.getRollout(projectId, published.rolloutId as string);
    expect(rollout).toMatchObject({ kind: "publish", state: "completed", targetDigest: digest });
    expect(rollout.events.map((e) => e.event)).toContain("completed");

    const runtime = await agent.getRuntime(projectId);
    expect(runtime).toMatchObject({ egress: "none", production: { digest, dynamic: true, state: "ready" } });
    expect(runtime.lastRollout?.rolloutId).toBe(published.rolloutId as string);
    const logs = await agent.getLogs(projectId, { tail: 10, since: new Date(0) });
    expect(logs).toMatchObject({ target: "production", untrusted: true });
    expect(logs.lines.some((l) => l.text.includes("hello from the app"))).toBe(true);
    const gone = (await agent.getLogs(projectId, { target: `preview:${preview.previewId}` }).catch((e: unknown) => e)) as ManyForgeApiError;
    expect([gone.status, gone.code]).toEqual([404, "preview_not_found"]); // that preview was deleted above

    const server = await admin.getServerRuntime();
    expect(server).toMatchObject({ capacity: { instances: { max: 2 } }, host: { memAvailableMiB: 2000, cgroupHeadroomMiB: null } });
    const forbidden = await agent.getServerRuntime().catch((error: unknown) => error);
    expect([(forbidden as ManyForgeApiError).status, (forbidden as ManyForgeApiError).code]).toEqual([403, "forbidden"]);
  });

  test("publish reports cleanupPending when the old instance could not be destroyed, and the live digest again is rolloutId null", async () => {
    const v1 = await upload("v1");
    await agent.createPreview(projectId, v1, 3600);
    expect(((await agent.publish(projectId, v1, null)) as ReleaseChange).changed).toBe(true);
    const oldSandbox = [...env.hosting.world.sandboxes.values()][0]!;
    const v2 = await upload("v2");
    await agent.createPreview(projectId, v2, 3600);
    env.hosting.world.beforeDestroy = (id) => {
      env.hosting.world.failDestroy = id === oldSandbox.id;
    };
    const published = (await agent.publish(projectId, v2, v1)) as ReleaseChange;
    expect(published).toMatchObject({ digest: v2, changed: true, cleanupPending: true });
    env.hosting.world.beforeDestroy = undefined;
    env.hosting.world.failDestroy = false;

    const again = (await agent.publish(projectId, v2, v2)) as ReleaseChange;
    expect(again).toMatchObject({ digest: v2, changed: false, rolloutId: null });
    expect(again).not.toHaveProperty("cleanupPending");
    // a malformed flag is refused, not passed on
    rewrite = (path, json) => (/\/publish$/.test(path) ? { ...json, cleanupPending: false } : json);
    await expect(agent.publish(projectId, v2, v2)).rejects.toBeInstanceOf(ManyForgeClientError);
  });

  test("a rollout still running is a pending result, and update_env reports its apply rollout", async () => {
    const digest = await upload("v1");
    await agent.createPreview(projectId, digest, 3600);
    const first = (await agent.publish(projectId, digest, null)) as ReleaseChange;
    expect(first.changed).toBe(true);

    const slow = (await setup({ mode: "artifact-hosting", hosting: { rolloutWaitMs: 30 } })) as Fixture;
    try {
      const base = inProcessFetch(slow);
      const client = createClient({ baseUrl: BASE_URL, token: slow.adminToken, fetch: base });
      const created = await client.createProject();
      const owner = createClient({ baseUrl: BASE_URL, token: created.token, fetch: base });
      const content = files("v1");
      const d = (await owner.uploadArtifact(created.id, await manifestOf(content), content)).digest;
      await owner.createPreview(created.id, d, 3600);
      // no fake time passes in this fetch, so the gate cannot finish inside the 30 ms the server waits
      const pending = await owner.publish(created.id, d, null);
      expect(pending).toMatchObject({ pending: true, state: expect.any(String) });
      expect((pending as { rolloutId: string }).rolloutId).toMatch(/^rol_/);
      await slow.hosting.clock.advance(10_000);
      await Bun.sleep(50);
      await slow.hosting.clock.advance(10_000);
    } finally {
      await slow.cleanup();
    }

    const applied = await agent.updateEnv(projectId, { scope: "production", set: { GREETING: "hi" } });
    expect(applied.rollout).toMatchObject({ state: "completed" });
    const stored = await agent.updateEnv(projectId, { scope: "production", set: { GREETING: "hi again" }, apply: false });
    expect(stored.rollout).toBeNull();
  });

  test("a failed gate is a typed API error with the rollout to read; arguments are validated before any request", async () => {
    const v1 = await upload("v1");
    const first = await agent.createPreview(projectId, v1, 3600);
    await agent.publish(projectId, v1, null);
    await agent.deletePreview(projectId, first.previewId); // the instance budget is two
    const v2 = await upload("v2");
    await agent.createPreview(projectId, v2, 3600); // the approval a publish needs

    env.hosting.world.onServed = (id) => env.hosting.world.setHealth(id, 500);
    const error = (await agent.publish(projectId, v2, v1).catch((e: unknown) => e)) as ManyForgeApiError;
    expect(error).toBeInstanceOf(ManyForgeApiError);
    expect([error.status, error.code]).toEqual([409, "health_check_failed"]);
    const rollout = await agent.getRollout(projectId, error.details?.rolloutId as string);
    expect(rollout).toMatchObject({ state: "failed", failureReason: "health_gate_failed", targetDigest: v2 });
    expect((await agent.getRuntime(projectId)).production).toMatchObject({ digest: v1, state: "ready" });

    const counted = inProcessFetch(env);
    const offline = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: counted });
    for (const run of [
      () => offline.getRollout(projectId, "nope"),
      () => offline.getRollout("../x", "rol_a"),
      () => offline.restartPreview(projectId, "not a preview id"),
      () => offline.getPreview(projectId, ""),
      () => offline.getLogs(projectId, { tail: 0 }),
      () => offline.getLogs(projectId, { tail: 1001 }),
      () => offline.getLogs(projectId, { target: "staging" }),
      () => offline.getLogs(projectId, { since: "not a time" }),
      () => offline.updateEnv(projectId, { scope: "production", set: { A: "1" }, apply: "yes" as never }),
    ]) {
      const failure = (await run().catch((e: unknown) => e)) as ManyForgeClientError;
      expect(failure).toBeInstanceOf(ManyForgeClientError);
      expect(failure.code).toBe("invalid_argument");
    }
    expect(counted.requests).toEqual([]); // nothing was sent
  });

  test("a direct publish of a dynamic artifact is still health-gated: a failed gate leaves production unmoved", async () => {
    const v1 = await upload("v1"); // never previewed
    const first = (await agent.publish(projectId, v1, null, { direct: true })) as ReleaseChange;
    expect(first).toMatchObject({ digest: v1, changed: true, seq: 1 });
    expect(first.rolloutId).toMatch(/^rol_/);
    expect((await agent.listReleases(projectId)).history[0]).toMatchObject({ seq: 1, source: "direct" });

    const v2 = await upload("v2");
    env.hosting.world.onServed = (id) => env.hosting.world.setHealth(id, 500);
    const error = (await agent.publish(projectId, v2, v1, { direct: true }).catch((e: unknown) => e)) as ManyForgeApiError;
    expect([error.status, error.code]).toEqual([409, "health_check_failed"]);
    expect((await agent.listReleases(projectId)).current?.digest).toBe(v1);
    expect((await agent.getRuntime(projectId)).production).toMatchObject({ digest: v1, state: "ready" });
  });

  test("responses are parsed strictly: a malformed answer is invalid_response, never passed on", async () => {
    const digest = await upload("v1");
    await agent.createPreview(projectId, digest, 3600);
    const published = (await agent.publish(projectId, digest, null)) as ReleaseChange;
    const cases: Array<[string, RegExp, (json: any) => any, () => Promise<unknown>]> = [
      ["runtime", /runtime$/, (j) => ({ ...j, egress: "everything" }), () => agent.getRuntime(projectId)],
      ["rollout", /rollouts\//, (j) => ({ ...j, state: "exploded" }), () => agent.getRollout(projectId, published.rolloutId as string)],
      ["rollout events", /rollouts\//, (j) => ({ ...j, events: "none" }), () => agent.getRollout(projectId, published.rolloutId as string)],
      ["logs untrusted", /logs/, (j) => ({ ...j, untrusted: false }), () => agent.getLogs(projectId)],
      ["logs stream", /logs/, (j) => ({ ...j, lines: [{ at: "x", stream: "kernel", text: "t" }] }), () => agent.getLogs(projectId)],
      ["server runtime", /\/v1\/runtime$/, (j) => ({ ...j, capacity: null }), () => admin.getServerRuntime()],
      ["pending rollout", /publish$/, () => ({ rolloutId: 5, state: "starting" }), () => agent.publish(projectId, digest, digest)],
    ];
    for (const [label, pattern, change, run] of cases) {
      rewrite = (path, json) => (pattern.test(path) ? change(json) : json);
      const failure = (await run().catch((e: unknown) => e)) as ManyForgeClientError;
      expect([label, failure instanceof ManyForgeClientError, failure.code]).toEqual([label, true, "invalid_response"]);
    }
    rewrite = undefined;
  });
});

describe("internet access through the SDK", () => {
  test("setEgress rolls the live app over, is idempotent, honours apply: false and shows each instance's policy", async () => {
    const digest = await upload("v1");
    await agent.publish(projectId, digest, null, { direct: true });
    expect((await agent.getRuntime(projectId)).production?.instance?.egress).toBe("none");

    const opened = await admin.setEgress(projectId, "public_internet");
    expect(opened).toEqual({ egress: "public_internet", rollout: { rolloutId: expect.stringMatching(/^rol_/), state: "completed" } });
    const view = await agent.getRuntime(projectId);
    expect([view.egress, view.production?.instance?.egress, view.instances.map((i) => i.egress)]).toEqual(["public_internet", "public_internet", ["public_internet"]]);
    expect(await admin.setEgress(projectId, "public_internet")).toEqual({ egress: "public_internet", rollout: null });
    expect(await admin.setEgress(projectId, "none", { apply: false })).toEqual({ egress: "none", rollout: null });
    expect((await agent.getRuntime(projectId)).production?.instance?.egress).toBe("public_internet");

    env.hosting.world.onServed = (id) => env.hosting.world.setHealth(id, 500);
    const failed = (await admin.setEgress(projectId, "none").catch((e: unknown) => e)) as ManyForgeApiError;
    expect([failed.status, failed.code, failed.details?.egressUpdated]).toEqual([409, "health_check_failed", true]);
    const refused = (await agent.setEgress(projectId, "public_internet").catch((e: unknown) => e)) as ManyForgeApiError;
    expect([refused.status, refused.code]).toEqual([403, "forbidden"]);
  });

  test("a rollout still running is reported as pending", async () => {
    const digest = await upload("v1");
    await agent.publish(projectId, digest, null, { direct: true });
    env.hosting.setRolloutWaitMs(20);
    env.hosting.world.onServed = (id) => env.hosting.world.setHealth(id, undefined);
    const still = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) }); // the fake clock stands still
    expect(await still.setEgress(projectId, "public_internet")).toEqual({
      egress: "public_internet",
      rollout: { rolloutId: expect.stringMatching(/^rol_/), state: "starting", pending: true },
    });
    for (const sandbox of env.hosting.world.sandboxes.values()) sandbox.health = "default";
    await env.hosting.settle(env.hosting.supervisor.idle());
  });

  test("bad arguments send nothing; answers are parsed strictly; an older server's instances have no egress", async () => {
    let sent = 0;
    const counting = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: async (input, init) => (sent++, inProcessFetch(env)(input, init)) });
    for (const run of [
      () => counting.setEgress(projectId, "allowlist" as never),
      () => counting.setEgress(projectId, "none", { apply: "yes" as never }),
      () => counting.setEgress("../x", "none"),
    ]) {
      expect(((await run().catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
    }
    expect(sent).toBe(0);

    const digest = await upload("v1");
    await agent.publish(projectId, digest, null, { direct: true });
    for (const change of [
      (j: any) => ({ ...j, egress: "all" }),
      (j: any) => ({ ...j, rollout: "done" }),
      (j: any) => ({ ...j, cleanupPending: false }),
      ({ rollout: _rollout, ...j }: any) => j,
    ]) {
      rewrite = (path, json) => (/egress$/.test(path) ? change(json) : json);
      expect(((await admin.setEgress(projectId, "none").catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_response");
    }
    rewrite = (path, json) => (/egress$/.test(path) ? { ...json, cleanupPending: true } : json);
    expect(await admin.setEgress(projectId, "none")).toEqual({ egress: "none", rollout: null, cleanupPending: true });

    // the views: absent unless a VM with the other policy may still run
    expect(await agent.getRuntime(projectId)).not.toHaveProperty("egressCleanupPending");
    expect(await admin.getServerRuntime()).not.toHaveProperty("egressCleanupPending");
    rewrite = (path, json) => (/\/runtime$/.test(path) ? { ...json, egressCleanupPending: /projects/.test(path) ? true : [projectId] } : json);
    expect((await agent.getRuntime(projectId)).egressCleanupPending).toBe(true);
    expect((await admin.getServerRuntime()).egressCleanupPending).toEqual([projectId]);
    rewrite = (path, json) => (/\/runtime$/.test(path) ? { ...json, egressCleanupPending: /projects/.test(path) ? "yes" : [1] } : json);
    for (const read of [() => agent.getRuntime(projectId), () => admin.getServerRuntime()]) {
      expect(((await read().catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_response");
    }

    rewrite = (path, json) => (/runtime$/.test(path) ? { ...json, instances: json.instances.map(({ egress: _egress, ...i }: any) => i) } : json);
    expect((await agent.getRuntime(projectId)).instances[0]).not.toHaveProperty("egress");
    rewrite = (path, json) => (/runtime$/.test(path) ? { ...json, instances: json.instances.map((i: any) => ({ ...i, egress: "all" })) } : json);
    expect(((await agent.getRuntime(projectId).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_response");
    rewrite = undefined;
  });
});
