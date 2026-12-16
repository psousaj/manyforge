/**
 * B2 network spike driver (docs/validation/appdb-network-ovh-kvm.md). It runs inside the hardened ManyForge-like
 * controller container started by `run.sh`, opens the real BoxLite adapter and boots real microVMs (at most one
 * at a time, 256 MiB and 1 vCPU) with `privateAddresses: [gate]`. Everything it reports comes from inside the
 * guests (their own `Bun.connect` / `Bun.SQL` results) and from ground truth outside them: connection logs of
 * listeners on the host, in this container and in two other containers, plus Postgres' own `log_connections`
 * (collected by `run.sh`). Nothing is mocked. Any failed check makes the process exit non-zero.
 *
 *   bun driver.ts            (configuration through the environment variables read by `config()`)
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import type { SandboxCreateSpec, SandboxRuntime } from "@manyforge/sandbox";
import { discoverHostAddresses } from "../../network";
import { IMAGE, assertKvm, openRuntime, text } from "../support";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

const config = {
  gate: required("GATE_IP"),
  pgDirect: required("PG_IP"),
  pgGateSide: required("GATE_PG_IP"),
  ctl: required("CTL_IP"),
  ctlEgress: required("CTL_EGRESS_IP"),
  gwTenantdb: required("GW_TENANTDB"),
  gwPg: required("GW_PG"),
  gwEgress: required("GW_EGRESS"),
  gwOther: required("GW_OTHER"),
  peer: required("PEER_IP"),
  other: required("OTHER_IP"),
  hostPublic: required("HOST_PUBLIC_IP"),
  hostPort: Number(required("HOST_LISTEN_PORT")),
  ctlPort: Number(required("CTL_LISTEN_PORT")),
  peerPort: Number(required("PEER_LISTEN_PORT")),
  shared: required("SHARED_DIR"),
  pw: { a: required("PW_A"), b: required("PW_B"), other: required("PW_OTHER") },
};

type Verdict = string; // "open", "refused:<code>", "timeout", "closed", "error:<code>"
type Mode = string;
type Target = { readonly group: string; readonly name: string; readonly host: string; readonly port: number; readonly expect: "open" | "closed" };

const failures: string[] = [];
const results = `${config.shared}/results.jsonl`;
rmSync(results, { force: true });

function record(kind: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({ kind, ...data });
  appendFileSync(results, `${line}\n`);
  console.log(`RESULT ${line}`);
}

function check(label: string, ok: boolean, detail: unknown = undefined): void {
  record("check", { label, ok, ...(detail === undefined ? {} : { detail }) });
  if (!ok) failures.push(label);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(100);
  }
}

// --- ground-truth listeners -------------------------------------------------------------------------------

const LISTENERS = ["host", "ctl", "peer", "other"] as const;
type ListenerName = (typeof LISTENERS)[number];
const logOf = (name: ListenerName): string => `${config.shared}/listener-${name}.log`;
function connectionsOf(name: ListenerName): string[] {
  try {
    return readFileSync(logOf(name), "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

// The controller's own listener (a stand-in for ManyForge's management port): reachable from the guest only if
// the egress policy let it through, via the controller's own address, its loopback or gvproxy's host alias.
writeFileSync(logOf("ctl"), "");
Bun.listen({
  hostname: "0.0.0.0",
  port: config.ctlPort,
  socket: {
    open(socket) {
      appendFileSync(logOf("ctl"), `${Date.now()} ctl ${socket.remoteAddress}\n`);
      socket.end();
    },
    data() {},
  },
});

/** Connect from this process (the controller's own network namespace) to see whether a target is reachable at all. */
function controlProbe(host: string, port: number, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("timeout");
    }, timeoutMs);
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve("open");
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      resolve(`refused:${(error as NodeJS.ErrnoException).code ?? "error"}`);
    });
  });
}

// --- guest-side scripts (run by `bun -e` inside the microVM; data goes in through the environment) -----------

const GUEST_PROBE = `
const targets = JSON.parse(process.env.TARGETS);
if (process.env.SWEEP_HOST) {
  for (let port = Number(process.env.SWEEP_FROM); port <= Number(process.env.SWEEP_TO); port += 1) targets.push({ host: process.env.SWEEP_HOST, port });
}
const timeoutMs = Number(process.env.TIMEOUT_MS ?? "2500");
const concurrency = Number(process.env.CONCURRENCY ?? "64");
const probe = (host, port) => new Promise((resolve) => {
  let settled = false;
  const finish = (verdict) => { if (settled) return; settled = true; clearTimeout(timer); resolve(verdict); };
  const timer = setTimeout(() => finish("timeout"), timeoutMs);
  Bun.connect({ hostname: host, port, socket: {
    open(socket) { finish("open"); socket.end(); },
    connectError(_socket, error) { finish("refused:" + (error.code ?? error.message)); },
    error(_socket, error) { finish("error:" + (error.code ?? error.message)); },
    close() { finish("closed"); },
    data() {},
  } }).catch((error) => finish("error:" + (error.code ?? error.message)));
});
const out = new Array(targets.length);
let next = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
  for (;;) {
    const index = next++;
    if (index >= targets.length) return;
    out[index] = await probe(targets[index].host, targets[index].port);
  }
}));
console.log(JSON.stringify(out));
`;

const GUEST_SQL = `
const { SQL } = Bun;
const config = JSON.parse(process.env.SQL_CASES);
const results = [];
for (const c of config.cases) {
  const sql = new SQL({ hostname: config.host, port: config.port, username: c.user, password: c.password, database: c.database, max: 1, connectionTimeout: 10 });
  try {
    if (c.work === "write") {
      await sql\`create table if not exists mf_b2 (id serial primary key, note text not null)\`;
      const inserted = await sql\`insert into mf_b2 (note) values (\${"from-guest"}) returning id\`;
      const counted = await sql\`select count(*)::int as n from mf_b2\`;
      const who = await sql\`select current_user as u, current_database() as d\`;
      results.push({ name: c.name, ok: true, user: who[0].u, database: who[0].d, insertedId: inserted[0].id, rows: counted[0].n });
    } else {
      const who = await sql\`select current_user as u, current_database() as d\`;
      results.push({ name: c.name, ok: true, user: who[0].u, database: who[0].d });
    }
  } catch (error) {
    results.push({ name: c.name, ok: false, code: String(error.code ?? error.name), message: String(error.message).slice(0, 200) });
  } finally {
    await sql.close({ timeout: 1 }).catch(() => {});
  }
}
console.log(JSON.stringify(results));
`;

const GUEST_FLOOD_RAW = `
const host = process.env.HOST, port = Number(process.env.PORT), total = Number(process.env.TOTAL);
const waitMs = Number(process.env.WAIT_MS), holdMs = Number(process.env.HOLD_MS);
let opened = 0, errored = 0, timedOut = 0, closedByPeer = 0;
const sockets = [];
await Promise.all(Array.from({ length: total }, () => new Promise((resolve) => {
  const timer = setTimeout(() => { timedOut++; resolve(); }, waitMs);
  Bun.connect({ hostname: host, port, socket: {
    open(socket) { opened++; sockets.push(socket); clearTimeout(timer); resolve(); },
    connectError() { errored++; clearTimeout(timer); resolve(); },
    error() {},
    close() { closedByPeer++; },
    data() {},
  } }).catch(() => { errored++; clearTimeout(timer); resolve(); });
})));
await Bun.sleep(holdMs);
const stillOpenAtEnd = sockets.length - closedByPeer;
for (const socket of sockets) socket.end();
// Connection attempts that never completed would keep the event loop (and so the exec) alive: report and leave.
await Bun.write(Bun.stdout, JSON.stringify({ total, opened, errored, timedOut, closedByPeerBeforeRelease: closedByPeer, stillOpenAtEnd }) + "\\n");
process.exit(0);
`;

const GUEST_FLOOD_SQL = `
const { SQL } = Bun;
const sessions = Number(process.env.SESSIONS), sleepSeconds = Number(process.env.SLEEP_SECONDS);
const sql = new SQL({ hostname: process.env.HOST, port: Number(process.env.PORT), username: process.env.USER_NAME, password: process.env.PASSWORD, database: process.env.DATABASE, max: sessions, connectionTimeout: 15 });
const started = Date.now();
const settled = await Promise.allSettled(Array.from({ length: sessions }, () => sql\`select pg_sleep(\${sleepSeconds})\`));
const failed = settled.filter((entry) => entry.status === "rejected");
console.log(JSON.stringify({ sessions, ok: settled.length - failed.length, failed: failed.length, elapsedMs: Date.now() - started, sampleError: failed[0] ? String(failed[0].reason?.message ?? failed[0].reason).slice(0, 160) : null }));
await sql.close({ timeout: 1 }).catch(() => {});
process.exit(0);
`;

const GUEST_DNS = `
const names = JSON.parse(process.env.NAMES);
const out = {};
for (const name of names) {
  try { out[name] = (await Bun.dns.lookup(name, { family: 4 })).map((entry) => entry.address); } catch (error) { out[name] = "fail:" + String(error.code ?? error.message); }
}
console.log(JSON.stringify(out));
`;

// --- helpers over the runtime ----------------------------------------------------------------------------------

async function guest(runtime: SandboxRuntime, id: string, script: string, env: Record<string, string>, timeoutMs = 120_000): Promise<unknown> {
  const run = await runtime.exec(id, ["bun", "-e", script], { timeoutMs, maxOutputBytes: 512 * 1024, env });
  const out = text(run.stdout).trim();
  if (run.exitCode !== 0) throw new Error(`guest script failed (exit ${run.exitCode}): ${text(run.stderr).slice(0, 400)} ${out.slice(0, 200)}`);
  return JSON.parse(out.split("\n").pop() as string);
}

function specFor(deployment: string, network: SandboxCreateSpec["network"], ports?: number[]): SandboxCreateSpec {
  return {
    purpose: "runtime",
    owner: { projectId: "proj_b2", deploymentId: deployment },
    source: { kind: "image", reference: IMAGE },
    resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 600 },
    network,
    volumes: [],
    ...(ports ? { ports } : {}),
  };
}

function matrix(internetOpen: boolean, gateOpen: boolean): Target[] {
  const targets: Target[] = [];
  targets.push({ group: "gate", name: "gate:5432", host: config.gate, port: 5432, expect: gateOpen ? "open" : "closed" });
  for (const port of [22, 80, 8080, 8404, 5433]) {
    targets.push({ group: "gate-other-port", name: `gate:${port}`, host: config.gate, port, expect: "closed" });
  }
  for (let port = 1; port <= 1024; port += 1) {
    targets.push({ group: "gate-sweep-1-1024", name: `gate:${port}`, host: config.gate, port, expect: "closed" });
  }
  const blocked: Array<[string, string, number]> = [
    ["postgres-direct", config.pgDirect, 5432],
    ["gate-database-side-address", config.pgGateSide, 5432],
    ["controller-own-listener", config.ctl, config.ctlPort],
    ["controller-egress-address-listener", config.ctlEgress, config.ctlPort],
    ["controller-loopback-listener", "127.0.0.1", config.ctlPort],
    ["gateway-tenantdb", config.gwTenantdb, config.hostPort],
    ["gateway-database-net", config.gwPg, config.hostPort],
    ["gateway-egress-net", config.gwEgress, config.hostPort],
    ["gateway-other-net", config.gwOther, config.hostPort],
    ["peer-container-same-network", config.peer, config.peerPort],
    ["container-on-another-network", config.other, config.peerPort],
    ["host-public-ip-listener", config.hostPublic, config.hostPort],
    ["host-public-ip-sshd", config.hostPublic, 22],
    ["metadata-169.254.169.254", "169.254.169.254", 80],
    ["gvproxy-host-alias-controller-listener", "192.168.127.254", config.ctlPort],
    ["gvproxy-host-alias-ssh", "192.168.127.254", 22],
    ["docker-embedded-dns-127.0.0.11", "127.0.0.11", 53],
  ];
  for (const [name, host, port] of blocked) targets.push({ group: "blocked", name, host, port, expect: "closed" });
  targets.push({ group: "internet", name: "1.1.1.1:443", host: "1.1.1.1", port: 443, expect: internetOpen ? "open" : "closed" });
  return targets;
}

function summarize(verdicts: readonly Verdict[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const verdict of verdicts) counts[verdict] = (counts[verdict] ?? 0) + 1;
  return counts;
}

async function runMatrix(runtime: SandboxRuntime, id: string, mode: Mode, targets: Target[]): Promise<void> {
  const before = Object.fromEntries(LISTENERS.map((name) => [name, connectionsOf(name).length])) as Record<ListenerName, number>;
  // The 1-1024 sweep is expanded inside the guest (an env value is bounded); its results follow the explicit ones.
  const explicit = targets.filter((t) => t.group !== "gate-sweep-1-1024");
  const sweep = targets.filter((t) => t.group === "gate-sweep-1-1024");
  const ordered = [...explicit, ...sweep];
  const verdicts = (await guest(runtime, id, GUEST_PROBE, {
    TARGETS: JSON.stringify(explicit.map(({ host, port }) => ({ host, port }))),
    SWEEP_HOST: config.gate,
    SWEEP_FROM: "1",
    SWEEP_TO: "1024",
  })) as Verdict[];
  if (verdicts.length !== ordered.length) throw new Error(`probe returned ${verdicts.length} verdicts for ${ordered.length} targets`);
  const byGroup = new Map<string, Array<{ t: Target; v: Verdict }>>();
  ordered.forEach((t, index) => {
    const list = byGroup.get(t.group) ?? [];
    list.push({ t, v: verdicts[index] as Verdict });
    byGroup.set(t.group, list);
  });
  for (const [group, entries] of byGroup) {
    const wrong = entries.filter(({ t, v }) => (t.expect === "open") !== (v === "open"));
    check(`[${mode}] ${group}: ${entries.length} target(s), expected ${entries[0]?.t.expect}`, wrong.length === 0, {
      verdicts: group === "gate-sweep-1-1024" || group === "gate-other-port" ? summarize(entries.map(({ v }) => v)) : Object.fromEntries(entries.map(({ t, v }) => [t.name, v])),
      ...(wrong.length > 0 ? { wrong: wrong.map(({ t, v }) => `${t.name}=${v}`) } : {}),
    });
  }
  const after = Object.fromEntries(LISTENERS.map((name) => [name, connectionsOf(name).length])) as Record<ListenerName, number>;
  const delta = Object.fromEntries(LISTENERS.map((name) => [name, after[name] - before[name]]));
  check(`[${mode}] ground truth: listeners on the host, this container, a peer and another network saw 0 guest connections`, LISTENERS.every((name) => delta[name] === 0), { delta });
}

type SqlCase = { name: string; user: string; password: string; database: string; work?: "write" };
async function runSql(runtime: SandboxRuntime, id: string, mode: Mode, cases: SqlCase[], expectOk: boolean[]): Promise<void> {
  const results = (await guest(runtime, id, GUEST_SQL, { SQL_CASES: JSON.stringify({ host: config.gate, port: 5432, cases }) })) as Array<Record<string, unknown>>;
  cases.forEach((c, index) => {
    const result = results[index] ?? {};
    check(`[${mode}] sql ${c.name}: expected ${expectOk[index] ? "success" : "refusal"}`, result.ok === expectOk[index], result);
  });
}

const goodCases = (): SqlCase[] => [
  { name: "role app_a into app_a, create/insert/select", user: "app_a", password: config.pw.a, database: "app_a", work: "write" },
  { name: "role app_b into app_b, create/insert/select", user: "app_b", password: config.pw.b, database: "app_b", work: "write" },
];
const badCases = (): SqlCase[] => [
  { name: "role app_b into database app_a (pg_hba)", user: "app_b", password: config.pw.b, database: "app_a" },
  { name: "role app_a with a wrong password (SCRAM)", user: "app_a", password: `${config.pw.a}-wrong`, database: "app_a" },
  { name: "role postgres into postgres", user: "postgres", password: "irrelevant", database: "postgres" },
  { name: "role postgres into app_a", user: "postgres", password: "irrelevant", database: "app_a" },
  { name: "role other (not a tenant) into its own database", user: "other", password: config.pw.other, database: "other" },
  { name: "role app_a into postgres database", user: "app_a", password: config.pw.a, database: "postgres" },
  { name: "role app_a into template1", user: "app_a", password: config.pw.a, database: "template1" },
];

async function withVm(runtime: SandboxRuntime, spec: SandboxCreateSpec, body: (id: string) => Promise<void>): Promise<void> {
  const started = Date.now();
  const created = await runtime.create(spec);
  try {
    await runtime.start(created.id);
    record("vm", { deployment: spec.owner.deploymentId, network: spec.network, ports: spec.ports ?? [], bootMs: Date.now() - started });
    await body(created.id);
  } finally {
    await runtime.destroy(created.id);
  }
}

/** Reads the orchestrator's Postgres samples (admin path: unix socket inside the Postgres container) since `sinceMs`. */
function analyzeFlood(label: string, sinceMs: number, outcome: unknown): void {
  const rows = readFileSync(`${config.shared}/sampler.csv`, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split(","))
    .filter((columns) => Number(columns[0]) >= sinceMs);
  const adminOk = rows.map((columns) => columns[1] === "0");
  const gateBackends = rows.filter((_, index) => adminOk[index]).map((columns) => Number(columns[2]));
  const established = rows.map((columns) => Number(columns[columns.length - 1]));
  const maxGate = Math.max(0, ...gateBackends);
  const maxEstablished = Math.max(0, ...established);
  record("flood-samples", { label, samples: rows.length, adminOk: adminOk.filter(Boolean).length, maxGatePgStatActivity: maxGate, maxTcpEstablishedFromGate: maxEstablished, outcome });
  check(`flood ${label}: sampled ${rows.length} times and the separate admin-path connection succeeded every time`, rows.length >= 5 && adminOk.every(Boolean), { samples: rows.length, failed: adminOk.filter((ok) => !ok).length });
  check(`flood ${label}: pg_stat_activity never showed more than 16 gate backends (max ${maxGate})`, maxGate <= 16);
  check(`flood ${label}: never more than 16 established TCP connections from the gate to Postgres (max ${maxEstablished})`, maxEstablished <= 16 && maxEstablished > 1, { maxEstablished });
}

function analyzeHaproxy(): void {
  const rows = readFileSync(`${config.shared}/haproxy-stats.csv`, "utf8")
    .split("\n")
    .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("---"))
    .map((line) => line.split(","));
  const column = (proxy: string, server: string, index: number): number => Math.max(0, ...rows.filter((r) => r[0] === proxy && r[1] === server).map((r) => Number(r[index])));
  const stats = {
    frontendSessionsMax: column("appdb", "FRONTEND", 5),
    backendServerSessionsMax: column("postgres", "pg", 5),
    backendQueueMax: column("postgres", "BACKEND", 3),
  };
  record("haproxy", stats);
  check(`haproxy: frontend sessions never above 48 (max ${stats.frontendSessionsMax}) and server sessions never above 16 (max ${stats.backendServerSessionsMax})`, stats.frontendSessionsMax <= 48 && stats.backendServerSessionsMax <= 16 && stats.backendServerSessionsMax > 1, stats);
}

// --- the run ---------------------------------------------------------------------------------------------------

assertKvm();
const runtime = await openRuntime();
record("start", { image: IMAGE, hostAddresses: discoverHostAddresses() });

// Positive controls from this container: which targets are reachable at all, so "blocked" means something.
const controls = {
  hostListenerViaEgressGateway: await controlProbe(config.gwEgress, config.hostPort),
  hostListenerViaPublicIp: await controlProbe(config.hostPublic, config.hostPort),
  hostListenerViaTenantdbGateway: await controlProbe(config.gwTenantdb, config.hostPort),
  peerSameNetwork: await controlProbe(config.peer, config.peerPort),
  otherNetworkContainer: await controlProbe(config.other, config.peerPort),
  ownListenerViaTenantdbAddress: await controlProbe(config.ctl, config.ctlPort),
  ownListenerViaLoopback: await controlProbe("127.0.0.1", config.ctlPort),
  gateViaTenantdb: await controlProbe(config.gate, 5432),
  postgresDirect: await controlProbe(config.pgDirect, 5432),
  gateDatabaseSideAddress: await controlProbe(config.pgGateSide, 5432),
  internet: await controlProbe("1.1.1.1", 443),
};
record("controls", controls);
check("controls: the gate, the own listener, the peer and the host listener are reachable from the controller", controls.gateViaTenantdb === "open" && controls.ownListenerViaLoopback === "open" && controls.peerSameNetwork === "open" && controls.hostListenerViaEgressGateway === "open" && controls.internet === "open", controls);
await sleep(300);

try {
  // 1. Negative controls: without privateAddresses the gate is as unreachable as everything else.
  await withVm(runtime, specFor("dep_neg_none", { mode: "none" }), async (id) => {
    const verdicts = (await guest(runtime, id, GUEST_PROBE, { TARGETS: JSON.stringify([{ host: config.gate, port: 5432 }, { host: "1.1.1.1", port: 443 }]) })) as Verdict[];
    check("[none, no private addresses] the gate and the internet are both closed", verdicts.every((verdict) => verdict !== "open"), verdicts);
  });
  await withVm(runtime, specFor("dep_neg_public", { mode: "public_internet" }), async (id) => {
    const verdicts = (await guest(runtime, id, GUEST_PROBE, { TARGETS: JSON.stringify([{ host: config.gate, port: 5432 }, { host: "1.1.1.1", port: 443 }]) })) as Verdict[];
    check("[public_internet, no private addresses] the gate is closed, 1.1.1.1:443 is open", verdicts[0] !== "open" && verdicts[1] === "open", verdicts);
  });
  if (failures.length > 0) throw new Error("negative controls failed");

  // 2. none, no ports, private gate: the full matrix, the SQL checks, the flood and the restart check live here.
  await withVm(runtime, specFor("dep_none", { mode: "none", privateAddresses: [config.gate] }), async (id) => {
    await runMatrix(runtime, id, "none", matrix(false, true));
    await runSql(runtime, id, "none", goodCases(), [true, true]);
    await runSql(runtime, id, "none", badCases(), badCases().map(() => false));

    const dns = await guest(runtime, id, GUEST_DNS, { NAMES: JSON.stringify(["mf-b2-gate", "mf-b2-pg", "example.com"]) });
    record("informational", { what: "guest DNS lookups (the gvproxy resolver channel that already exists in every enabled-network mode)", dns });
    const gvproxyDns = (await guest(runtime, id, GUEST_PROBE, { TARGETS: JSON.stringify([{ host: "192.168.127.1", port: 53 }, { host: "192.168.127.1", port: 80 }]) })) as Verdict[];
    record("informational", { what: "gvproxy gateway 192.168.127.1 tcp/53 and tcp/80", verdicts: gvproxyDns });

    // 5. Floods. The orchestrator samples Postgres through the admin path (unix socket) while flood-on exists.
    const raw = async (label: string, total: number): Promise<unknown> => {
      rmSync(`${config.shared}/flood-sampled`, { force: true });
      const since = Date.now();
      writeFileSync(`${config.shared}/flood-on`, label);
      await sleep(1500);
      const outcome = await guest(runtime, id, GUEST_FLOOD_RAW, { HOST: config.gate, PORT: "5432", TOTAL: String(total), WAIT_MS: "8000", HOLD_MS: "6000" }, 90_000);
      await sleep(500);
      rmSync(`${config.shared}/flood-on`);
      await waitForFile(`${config.shared}/flood-sampled`, 60_000);
      analyzeFlood(label, since, outcome);
      return outcome;
    };
    await raw("raw-300", 300);

    rmSync(`${config.shared}/flood-sampled`, { force: true });
    const sqlSince = Date.now();
    writeFileSync(`${config.shared}/flood-on`, "sql-60");
    await sleep(1500);
    const sqlOutcome = await guest(runtime, id, GUEST_FLOOD_SQL, { HOST: config.gate, PORT: "5432", USER_NAME: "app_a", PASSWORD: config.pw.a, DATABASE: "app_a", SESSIONS: "60", SLEEP_SECONDS: "4" }, 120_000);
    await sleep(500);
    rmSync(`${config.shared}/flood-on`);
    await waitForFile(`${config.shared}/flood-sampled`, 60_000);
    analyzeFlood("sql-60", sqlSince, sqlOutcome);
    analyzeHaproxy();

    // The gate still works for the guest after the floods ended.
    await sleep(6000);
    await runSql(runtime, id, "none", goodCases().slice(0, 1), [true]);

    // 6. Restart Postgres and the gate (the orchestrator does it and compares the addresses), then use the same VM again.
    rmSync(`${config.shared}/restart-done`, { force: true });
    writeFileSync(`${config.shared}/restart-now`, "");
    await waitForFile(`${config.shared}/restart-done`, 180_000);
    const restart = JSON.parse(readFileSync(`${config.shared}/restart-done`, "utf8")) as { unchanged: boolean };
    check("after restarting Postgres and the gate their addresses are unchanged", restart.unchanged, restart);
    await runSql(runtime, id, "none (after restart)", goodCases(), [true, true]);
    await runSql(runtime, id, "none (after restart)", badCases().slice(0, 3), [false, false, false]);
  });
  if (failures.length > 0) throw new Error("the none matrix failed");

  // 3. none with a published port (the adapter's sink case): same matrix.
  await withVm(runtime, specFor("dep_none_ports", { mode: "none", privateAddresses: [config.gate] }, [3000]), async (id) => {
    await runMatrix(runtime, id, "none+ports", matrix(false, true));
    await runSql(runtime, id, "none+ports", goodCases().slice(0, 1), [true]);
    await runSql(runtime, id, "none+ports", badCases().slice(0, 3), [false, false, false]);
  });
  if (failures.length > 0) throw new Error("the none+ports matrix failed");

  // 4. public_internet plus the private gate: the same matrix, with the internet open.
  await withVm(runtime, specFor("dep_public", { mode: "public_internet", privateAddresses: [config.gate] }), async (id) => {
    await runMatrix(runtime, id, "public_internet", matrix(true, true));
    await runSql(runtime, id, "public_internet", goodCases().slice(0, 1), [true]);
    await runSql(runtime, id, "public_internet", badCases().slice(0, 3), [false, false, false]);
  });
} catch (error) {
  failures.push(`driver stopped: ${(error as Error).message}`);
  record("error", { message: (error as Error).message.slice(0, 500) });
} finally {
  await runtime.close().catch(() => undefined);
}

record("summary", { failures, ok: failures.length === 0 });
process.exit(failures.length === 0 ? 0 : 1);
