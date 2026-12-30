/**
 * The controller process of the hosting KVM suite (`bun run test:hosting`): it opens the real BoxLite adapter, the real
 * supervisor, SQLite, the filesystem artifact store, and a tiny proxy, and takes JSON commands on stdin. It is a
 * separate process so the suite can SIGKILL it and watch a new one reconcile. Test code: never imported by ManyForge.
 *
 *   bun controller.ts <work dir>     (HOME and XDG_DATA_HOME must point inside the work dir)
 */
import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { chmod, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { BoxliteSandboxRuntime } from "@manyforge/boxlite-runtime";
import { DEFAULT_ARTIFACT_LIMITS, guardRuntimeDescriptor, openArtifactStore, parseArtifactManifest, type ArtifactLimits } from "@manyforge/artifacts";
import { createDynamicHosting, createPreviewAccessToken, createPreviewGateway, createProductionGateway, previewHostname } from "@manyforge/gateway";
import { createSecretBox } from "@manyforge/secrets";
import {
  ArtifactRuntimeStore,
  ENV_HKDF_INFO,
  PreviewStore,
  ProjectEnvStore,
  ProjectRuntimeStore,
  ReleaseStore,
  RolloutStore,
  RuntimeInstanceStore,
  openStorage,
} from "@manyforge/storage";
import { createHostProbe, createRuntimeHooks, createSupervisor, hostingConfig, httpHealthProbe, systemClock } from "../index";

const work = process.argv[2];
if (!work?.startsWith("/")) throw new Error("usage: controller.ts <absolute work dir>");
const emit = (value: unknown) => console.log(JSON.stringify(value));
const t0 = Date.now();

const dataDir = join(work, "data");
const storeRoot = join(dataDir, "store");
await mkdir(storeRoot, { recursive: true, mode: 0o700 });
await chmod(storeRoot, 0o700);
const storage = openStorage(join(dataDir, "manyforge.db"));
const store = await openArtifactStore({ root: storeRoot, limits: { ...DEFAULT_ARTIFACT_LIMITS, maxEntries: 10_000, maxTotalBytes: 192 * 1024 * 1024 } });
const releases = new ReleaseStore(storage.db);
const previews = new PreviewStore(storage.db);
const instances = new RuntimeInstanceStore(storage.db);
const rollouts = new RolloutStore(storage.db);
const runtimes = new ArtifactRuntimeStore(storage.db);
const projectRuntime = new ProjectRuntimeStore(storage.db);
// The env key is read from the work dir so a restarted controller can open what the first one sealed.
const keyFile = join(dataDir, "secrets.key");
const keyHex = await readFile(keyFile, "utf8").catch(async () => {
  const fresh = createHash("sha256").update(`kvm-suite-${Date.now()}-${Math.random()}`).digest("hex");
  await Bun.write(keyFile, fresh);
  await chmod(keyFile, 0o600);
  return fresh;
});
const env = new ProjectEnvStore(storage.db, createSecretBox({ masterKey: Buffer.from(keyHex, "hex"), info: ENV_HKDF_INFO }));

const hooks = createRuntimeHooks();
const singleVm = process.env.MANYFORGE_HOSTING_KVM_SINGLE_VM === "1";
const runtimeLimits = {
  maxSandboxes: singleVm ? 1 : 2,
  maxTotalMemoryMiB: singleVm ? 256 : 512,
  maxCpuCount: 1,
  maxMemoryMiB: 256,
  maxDiskMiB: 1024,
};
const runtime = await BoxliteSandboxRuntime.open({
  homeDir: join(work, "boxlite-home"),
  stateDir: join(work, "state"),
  jailerEnabled: false,
  // These are reconciliation scan roots, not BoxLite socket placement. The focused test runs under
  // systemd PrivateTmp, so only its private /tmp/bl-<uid> is scanned; jailer-off means no cgroup cleanup.
  ...(singleVm ? {
    socketDirs: [`/tmp/bl-${process.getuid?.() ?? 0}`],
    cgroupDirs: [],
  } : {}),
  limits: {
    ...runtimeLimits,
    maxLifetimeSeconds: 7 * 24 * 3600,
    maxExecOutputBytes: 1024 * 1024,
    maxTransferBytes: 192 * 1024 * 1024,
  },
  isOwnerLive: () => false, // a restarted controller adopts nothing
  onServeOutput: hooks.onServeOutput,
  onServeExit: hooks.onServeExit,
  onDiagnostic: (text, code) => emit({ event: "diagnostic", text: text.slice(0, 200), code }),
});
emit({
  event: "runtime_open",
  ms: Date.now() - t0,
  limits: runtimeLimits,
  reconciliation: JSON.parse(JSON.stringify(runtime.reconciliation ?? null)),
});

const supervisor = createSupervisor({
  runtime,
  hooks,
  artifacts: store,
  runtimes,
  instances,
  rollouts,
  releases,
  previews,
  env,
  projectRuntime,
  config: hostingConfig({
    logDir: join(dataDir, "runtime", "logs"),
    ...(singleVm ? { maxInstances: 1, maxMemoryMiB: 256 } : {}),
  }),
  clock: systemClock,
  probe: httpHealthProbe,
  host: createHostProbe({ dataDir }),
  hosts: { site: (id) => `${id}.sites.kvm.test`, preview: (id) => `${id}.previews.kvm.test` },
  onEvent: (event) => emit({ ...event, event: "supervisor", what: event.event }),
});

// ---- a minimal proxy (the real one is the gateway's, block 5): /site/<project>/... and /preview/<id>/...
const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const [, kind, id, ...rest] = url.pathname.split("/");
    const target = kind === "site" ? ({ kind: "site", projectId: id ?? "" } as const) : kind === "preview" ? ({ kind: "preview", previewId: id ?? "" } as const) : undefined;
    if (target === undefined) return new Response("not found", { status: 404 });
    const route = supervisor.routeFor(target);
    if (!route.ok) return new Response(route.reason, { status: 503, headers: { "x-unavailable": route.reason } });
    try {
      const upstream = await fetch(`http://${route.endpoint.host}:${route.endpoint.port}/${rest.join("/")}${url.search}`, { method: request.method, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      const body = new Uint8Array(await upstream.arrayBuffer());
      return new Response(body, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/plain", "x-live-digest": route.liveDigest } });
    } catch {
      return new Response("bad gateway", { status: 502 });
    } finally {
      route.release();
    }
  },
});

// ---- the real gateways (block 5) in front of the real supervisor, driven through `fetch` exactly as `Bun.serve` would call it
const GATEWAY_SECRET = new Uint8Array(32).fill(11);
const SITE_BASE = "sites.kvm.test";
const PREVIEW_BASE = "previews.kvm.test";
const dynamic = createDynamicHosting({ router: supervisor, runtimes });
const siteGateway = createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts: store, dynamic });
const previewGateway = createPreviewGateway({ baseDomain: PREVIEW_BASE, secret: GATEWAY_SECRET, previews, artifacts: store, dynamic });
// A real listener, so Bun's own `server` object (requestIP, per-request timeout) is what the gateways see.
const gatewayServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 30,
  fetch: (request, server) => {
    const host = new URL(request.url).hostname;
    if (host.endsWith(`.${SITE_BASE}`)) return siteGateway.fetch(request, server);
    return previewGateway.fetch(request, server);
  },
});
const mintToken = (a: { previewId: string; expiresAt: number }) => ({
  token: createPreviewAccessToken({ secret: GATEWAY_SECRET, previewId: a.previewId, expiresAt: Math.min(a.expiresAt, Date.now() + 600_000) }),
  previewHost: previewHostname(a.previewId, PREVIEW_BASE),
});

// A stand-in for the ManyForge listener (and a canary for any other host service): every connection is counted.
let listenerConnections = 0;
const listener = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { open: () => void listenerConnections++, data() {} } });

function hostAddresses() {
  const all: string[] = [];
  let dockerGateway: string | undefined;
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4") continue;
      all.push(entry.address);
      if (name === "docker0") dockerGateway = entry.address;
    }
  }
  const isPrivate = (ip: string) => /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(ip);
  return { publicIp: all.find((ip) => !isPrivate(ip)), dockerGateway, all };
}

async function guestShell(sandboxId: string, script: string) {
  const result = await runtime.exec(sandboxId, ["sh", "-c", script], { timeoutMs: 90_000, maxOutputBytes: 64 * 1024 });
  return { code: result.exitCode, out: new TextDecoder().decode(result.stdout).trim(), err: new TextDecoder().decode(result.stderr).trim().slice(0, 300) };
}

/** Runs a test script inside the guest that serves `target`. */
async function guestExec(a: { target: unknown; script: string }) {
  const route = supervisor.routeFor(a.target as never);
  if (!route.ok) throw new Error(`no route: ${route.reason}`);
  const port = route.endpoint.port;
  route.release();
  for (const info of await runtime.list()) {
    const inspected = await runtime.inspect(info.id);
    if (inspected.endpoints?.some((endpoint) => endpoint.port === port)) return guestShell(info.id, a.script);
  }
  throw new Error("no sandbox owns that endpoint");
}

/** From inside the guest that serves `target`, try to reach the places a tenant must never reach. */
async function guestProbe(a: { target: unknown; otherPorts?: number[]; extra?: Array<[string, number]> }) {
  const route = supervisor.routeFor(a.target as never);
  if (!route.ok) throw new Error(`no route: ${route.reason}`);
  const port = route.endpoint.port;
  route.release();
  let sandbox: { id: string } | undefined;
  for (const info of await runtime.list()) {
    const inspected = await runtime.inspect(info.id);
    if (inspected.endpoints?.some((endpoint) => endpoint.port === port)) sandbox = inspected;
  }
  if (sandbox === undefined) throw new Error("no sandbox owns that endpoint");
  const { publicIp, dockerGateway } = hostAddresses();
  const bridgeGateway = (await guestShell(sandbox.id, "ip route 2>/dev/null | awk '/^default/ {print $3; exit}'")).out; // the bridge gateway, empty when the guest has no NIC
  const targets: Array<[string, number]> = [];
  const listenerPort = listener.port as number;
  const proxyPort = proxy.port as number;
  const hostPorts = [listenerPort, proxyPort, 22, 80, ...(a.otherPorts ?? [])];
  for (const hostPort of hostPorts) {
    if (publicIp !== undefined) targets.push([publicIp, hostPort]);
    if (dockerGateway !== undefined) targets.push([dockerGateway, hostPort]);
    if (bridgeGateway !== "") targets.push([bridgeGateway, hostPort]);
    targets.push(["127.0.0.1", hostPort]); // loopback inside the guest is the guest itself
  }
  targets.push(["169.254.169.254", 80], ...(a.extra ?? []));
  const script = targets.map(([host, p]) => `if nc -w 3 ${host} ${p} </dev/null >/dev/null 2>&1; then echo "OPEN ${host}:${p}"; else echo "BLOCKED ${host}:${p}"; fi`).join("; ");
  listenerConnections = 0;
  const probe = await guestShell(sandbox.id, script);
  const verdicts: Record<string, string> = {};
  for (const line of probe.out.split("\n")) {
    const [verdict, name] = line.split(" ");
    if (verdict !== undefined && name !== undefined) verdicts[name] = verdict;
  }
  const hasNic = (await guestShell(sandbox.id, "ip -4 addr show eth0 2>&1 | grep -c inet || true")).out;
  return { sandboxId: sandbox.id, guestPort: port, bridgeGateway, hasNic, publicIp, dockerGateway, listenerPort, proxyPort, verdicts, listenerConnections, shellCode: probe.code, shellErr: probe.err, appPort: null as number | null };
}

// ---- commands
type Command = { id: number; cmd: string } & Record<string, unknown>;

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

async function upload(projectId: string, dir: string, limits?: ArtifactLimits) {
  const paths = (await walk(dir)).sort();
  const files = new Map<string, Uint8Array>();
  for (const path of paths) files.set(relative(dir, path), new Uint8Array(await readFile(path)));
  const entries = [...files].map(([path, data]) => ({ path, size: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") }));
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const manifest = parseArtifactManifest({ version: 1, entries }, limits ?? DEFAULT_ARTIFACT_LIMITS); // the production admission limits unless told otherwise
  const guard = guardRuntimeDescriptor(manifest, entries.map((e) => ({ path: e.path, chunks: e.size === 0 ? [] : [files.get(e.path) as Uint8Array] })));
  const result = await store.commit({ projectId, manifest: { version: 1, entries }, files: guard.files });
  const descriptor = guard.descriptor();
  if (descriptor !== undefined) runtimes.record(projectId, result.artifact.digest, descriptor);
  return { digest: result.artifact.digest, files: entries.length, bytes: manifest.totalBytes };
}

function vmRssMiB(): number {
  let total = 0;
  for (const name of Bun.spawnSync(["ls", "/proc"]).stdout.toString().split("\n")) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const cmd = Bun.spawnSync(["cat", `/proc/${name}/cmdline`]).stdout.toString();
      if (!cmd.includes("boxlite")) continue;
      const status = Bun.spawnSync(["cat", `/proc/${name}/status`]).stdout.toString();
      const match = /VmRSS:\s+([0-9]+) kB/.exec(status);
      if (match) total += Number(match[1]);
    } catch {
      // gone
    }
  }
  return Math.round(total / 1024);
}

function controllerChildren(): Array<{ pid: number; startTicks: number }> {
  const children = new Map<number, Array<{ pid: number; startTicks: number }>>();
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]); // fields[0] starts at proc stat field 3.
      const startTicks = Number(fields[19]); // proc stat field 22.
      if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(startTicks)) continue;
      const list = children.get(ppid) ?? [];
      list.push({ pid, startTicks });
      children.set(ppid, list);
    } catch {
      // The process exited while /proc was being sampled.
    }
  }
  const found: Array<{ pid: number; startTicks: number }> = [];
  const queue = [process.pid];
  for (let index = 0; index < queue.length; index++) {
    for (const child of children.get(queue[index] as number) ?? []) {
      queue.push(child.pid);
      found.push({ pid: child.pid, startTicks: child.startTicks });
    }
  }
  return found;
}

const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown> | unknown> = {
  mintToken: (a) => mintToken(a as never),
  setEgress: (a) => projectRuntime.setEgress(a.projectId as string, a.egress as never),
  guestProbe: (a) => guestProbe(a as never),
  guestExec: (a) => guestExec(a as never),
  retireProject: (a) => supervisor.retireProject(a.projectId as string),
  hello: () => ({ proxyPort: proxy.port, gatewayPort: gatewayServer.port, siteHostSuffix: SITE_BASE, pid: process.pid }),
  project: () => {
    const id = `prj_${crypto.randomUUID()}`;
    storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${id}', '${new Date().toISOString()}')`);
    return { id };
  },
  upload: (a) => upload(a.projectId as string, a.dir as string, a.limits as ArtifactLimits | undefined),
  approve: (a) => {
    const created = previews.create({ projectId: a.projectId as string, digest: a.digest as string, ttlMs: (a.ttlMs as number | undefined) ?? 3_600_000 });
    if (!created.ok) throw new Error("preview not created");
    return { previewId: created.previewId, previewGenerationId: created.generationId, expiresAt: created.expiresAt };
  },
  previewCreated: (a) => supervisor.previewCreated(a as never),
  restartPreview: (a) => supervisor.restartPreview(a.previewId as string),
  deletePreview: async (a) => {
    const previewId = a.previewId as string;
    if (a.previewGenerationId !== undefined) {
      if (typeof a.previewGenerationId !== "number" || typeof a.projectId !== "string") {
        throw new TypeError("generation-specific preview deletion requires projectId and numeric previewGenerationId");
      }
      await supervisor.previewDeleted(previewId, a.previewGenerationId);
      return {
        deleted: previews.deleteForProjectGeneration(a.projectId, previewId, a.previewGenerationId),
      };
    }
    await supervisor.previewDeleted(previewId);
    return { deleted: previews.delete(previewId) };
  },
  publish: (a) => supervisor.publish(a as never),
  rollback: (a) => supervisor.rollback(a as never),
  applyEnv: (a) => supervisor.applyEnv(a as never),
  envSet: (a) => env.update(a.projectId as string, { scopes: a.scopes as ("preview" | "production")[], set: a.set as Record<string, string>, unset: (a.unset as string[] | undefined) ?? [] }),
  route: (a) => {
    const r = supervisor.routeFor(a.target as never);
    if (r.ok) {
      r.release();
      return { ok: true, liveDigest: r.liveDigest, instanceId: r.instanceId, endpoint: r.endpoint };
    }
    return r;
  },
  status: () => supervisor.status(),
  logs: (a) => supervisor.logs(a.target as never, { tail: (a.tail as number | undefined) ?? 100 }),
  // (`id` is the request id of the command envelope, so the instance id travels as `instanceId`)
  persistedLog: async (a) => (await readFile(join(dataDir, "runtime", "logs", `${a.instanceId as string}.log`), "utf8").catch(() => null)),
  instanceEvents: (a) => instances.events(a.instanceId as string),
  instances: (a) => instances.list(a.projectId as string, { limit: 50 }),
  pointer: (a) => releases.current(a.projectId as string) ?? null,
  stats: () => {
    const meminfo = /MemAvailable:\s+([0-9]+) kB/.exec(Bun.spawnSync(["cat", "/proc/meminfo"]).stdout.toString());
    return { vmRssMiB: vmRssMiB(), memAvailableMiB: meminfo ? Math.round(Number(meminfo[1]) / 1024) : null };
  },
  controllerChildren: () => controllerChildren(),
  shutdown: async () => {
    await supervisor.close();
    await runtime.close();
    proxy.stop(true);
    listener.stop(true);
    gatewayServer.stop(true);
    setTimeout(() => process.exit(0), 50);
    return {};
  },
};

// Startup: reconcile like the production process would, then announce.
const reconcileStarted = Date.now();
const report = await supervisor.reconcile();
emit({ event: "reconciled", ms: Date.now() - reconcileStarted, totalMs: Date.now() - t0, report });
emit({ event: "ready", proxyPort: proxy.port, gatewayPort: gatewayServer.port, pid: process.pid });

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim() === "") continue;
  const command = JSON.parse(line) as Command;
  const handler = handlers[command.cmd];
  const started = Date.now();
  try {
    if (handler === undefined) throw new Error(`unknown command ${command.cmd}`);
    const result = await handler(command);
    emit({ id: command.id, ok: true, ms: Date.now() - started, result });
  } catch (error) {
    emit({ id: command.id, ok: false, ms: Date.now() - started, error: error instanceof Error ? `${error.name}: ${error.message}` : "error" });
  }
}
void stat;
