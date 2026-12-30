/**
 * A server with dynamic hosting for egress.spec.ts (global-setup.ts starts a static-only one, which has no internet-access setting).
 * Run with Bun. It is the real management API, stores and supervisor over the server tests' FAKE sandbox (packages/server
 * test-support): no microVM runs, so it proves what the dashboard shows and sends, never the network policy itself.
 *
 * Two loopback ports: the management host (behind the spec's TLS front) and a control port for what an operator cannot do from the
 * page: `POST /seed {kind, name, preview?}` and `POST /health {mode}`, the health of the VMs started from then on: `ok`, `failing`
 * (the health check answers 500) or `silent` (it does not answer and time stands still, so a rollout stays unfinished).
 */
import { loadDashboardFiles } from "../../server/src/dashboard-static.ts";
import { api, call, MGMT, NOW, setup, testMcpConfig, uploadInit } from "../../server/src/test-support.ts";
import { encodeArtifactUpload } from "../../server/src/upload-format.ts";

const [port, controlPort] = process.argv.slice(2).map(Number);
// The operator password of this configuration is the one global-setup.ts exports.
const env = await setup({ mode: "artifact-hosting", hosting: { config: { maxInstances: 64, maxMemoryMiB: 65_536 } }, mcp: await testMcpConfig(), dashboardFiles: loadDashboardFiles() ?? null });
const { hosting, server, adminToken } = env;
hosting.world.hostMemAvailableMiB = 131_072; // capacity is not what these tests are about

// Both test clocks start at a fixed date; the browser's is the real one, and a preview must not look expired to it.
const ahead = Date.now() - NOW;
if (ahead > 0) {
  env.clock.now += ahead;
  await hosting.clock.advance(ahead, { settleRounds: 1 });
}

// The supervisor's time moves only while there is work to finish, so nothing idles out during a test.
let inFlight = 0;
let mode = "ok";
let stopped = false;
const track = (promise) => {
  inFlight++;
  return promise.finally(() => inFlight--);
};
const working = () => mode !== "silent" && (inFlight > 0 || hosting.supervisor.status().unfinishedRollouts.length > 0);
void (async () => {
  while (!stopped) {
    if (working()) await hosting.clock.advance(250);
    else await Bun.sleep(5);
  }
})();

function setHealth(next) {
  mode = next;
  hosting.setRolloutWaitMs(next === "silent" ? 50 : 10_000);
  hosting.world.onServed = next === "ok" ? undefined : (id) => hosting.world.setHealth(id, next === "failing" ? 500 : undefined);
  if (next === "ok") for (const sandbox of hosting.world.sandboxes.values()) sandbox.health = "default";
}

const DESCRIPTOR = { schema: 1, kind: "elysia", runtime: "bun-1.4.5", entry: "server/entry.mjs", health: { path: "/healthz", timeoutSeconds: 5 }, env: { required: [], optional: [] } };
const FILES = {
  static: { "index.html": "<!doctype html><title>site</title>" },
  app: { "server/entry.mjs": "export default 1;", ".manyforge/runtime.json": JSON.stringify(DESCRIPTOR) },
};

async function request(method, path, body) {
  const reply = await track(api(server, path, adminToken, method, body));
  if (reply.status >= 300) throw new Error(`${method} ${path}: ${reply.status} ${reply.text}`);
  return reply.json;
}

async function seed({ kind, name, preview = false }) {
  const { id } = await request("POST", "/v1/projects", { name });
  if (kind === "empty") return { id };
  const upload = encodeArtifactUpload(FILES[kind]);
  const stored = await track(call(server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(upload, adminToken)));
  if (stored.status !== 201) throw new Error(`upload: ${stored.status} ${stored.text}`);
  await request("POST", `/v1/projects/${id}/publish`, { digest: upload.digest, expectedCurrentDigest: null, direct: true });
  if (preview) {
    await request("POST", `/v1/projects/${id}/previews`, { digest: upload.digest, ttlSeconds: 86_400 });
    await track(hosting.supervisor.idle());
  }
  return { id };
}

const listener = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 30,
  fetch: (incoming, peer) => track(Promise.resolve(server.fetch(incoming, peer)).then(async (response) => {
    // A restarted preview comes up after the answer.
    if (incoming.method !== "GET" && mode !== "silent") void track(hosting.supervisor.idle());
    return response;
  })),
});
const control = Bun.serve({
  hostname: "127.0.0.1",
  port: controlPort,
  async fetch(incoming) {
    const body = await incoming.json();
    if (new URL(incoming.url).pathname === "/seed") return seed(body).then(Response.json, (error) => new Response(String(error), { status: 500 }));
    setHealth(body.mode);
    return Response.json({});
  },
});
console.log(`listening on ${port}`);

process.on("SIGTERM", async () => {
  await listener.stop(true);
  await control.stop(true);
  stopped = true;
  await env.cleanup();
  process.exit(0);
});
