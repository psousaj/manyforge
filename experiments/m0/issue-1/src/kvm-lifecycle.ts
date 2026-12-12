// M0 #1 KVM-only lifecycle probe (diagnostic fixture, NOT production code).
//
//   bun install --frozen-lockfile && bun run kvm
//
// No user arguments. Hard preflight, no fallback to host execution.
//
// PID-namespace containment (scripts/pidns-launch.sh, src/pidns.ts): the supervisor MUST be PID 1 of a fresh,
// unprivileged PID namespace with a namespace-local /proc, because pinned BoxLite 0.16.4 signals numeric PIDs
// (shim.rs graceful_stop `libc::kill(pid, ..)`, force-remove path included): outside such a namespace a reused
// PID could reach an unrelated host process. Preflight refuses to run otherwise. Phase children re-verify namespace,
// uid map, capabilities and procfs AND must complete a bounded IPC challenge with this run's live supervisor
// (handshake.ts) before the SDK is imported, so a direct or adopted `--phase` cannot reach the SDK (accident
// guard, not a boundary against a hostile same-UID actor). Only an independently verified PRIMARY remove can
// pass; a recovery cleanup is reported separately and never turns a failed run into a pass. The probe signals only the phase children it spawned. When it exits, namespace
// teardown kills any leftover process: that is CONTAINMENT, never reported as SDK cleanup success. Success
// requires, after the remove phase worker exited, no remaining process in the namespace and no owned listener.
// The force-remove fallback of earlier drafts was dropped: cleanup is SDK stop + non-force remove only.
//
// Pinned upstream v0.16.4 facts this relies on:
//  * JsBoxlite.close() is a no-op and a BoxLite home is guarded by an exclusive
//    flock, so a second runtime can only exist once the first process exited.
//    Each phase therefore runs in its own OWNED child process; the supervisor
//    signals only children it spawned and only after a join (`close`) may another
//    phase start.
//  * Published ports of a Running box are unresolved (`None`) for a handle that
//    has not attached (litebox/ports.rs resolved_from_state; box_impl.rs tests
//    L3264-L3309). They are therefore read from the started handle's `box.info()`
//    in the creator, and from `b.info()` only AFTER an exec in the reattacher.
//    Before any exec the reattacher uses runtime metadata (`getInfo` pid /
//    startedAt) plus the saved port's real /proc listener plus the served token.
//  * Removal may delete the row even if stopping the shim failed
//    (runtime/rt_impl.rs L1321-L1374), and the recorded pid is only the OUTER launcher
//    (shim.rs graceful_stop). Row absence and launcher-pid absence are never proof:
//    removal is "verified" only when the worker reports it AND the supervisor itself sees
//    the recorded VM pid gone, no listener on the recorded host port, and nothing but
//    itself (plus inert zombies, which upstream is_process_alive also treats as dead)
//    left in the private PID namespace. Otherwise nothing unknown is removed, the private
//    run directory is preserved, exit 1.
//  * Local publication without `hostIp` binds every interface, so loopback is
//    requested and the real host listener checked. Upstream copy refuses the guest
//    /tmp tmpfs; transfers use /root.
//
// Exit codes: 0 pass | 1 failure / unverified cleanup | 2 preflight | 130/143 signals.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import sdkPackage from "@boxlite-ai/boxlite/package.json";
import { EXPECTED_BOXLITE_VERSION, EXPECTED_BUN_VERSION, GUEST_IMAGE } from "./constants.ts";
import { describeProc, phaseNamespaceProblems, quiescenceProblems, readNsFacts, readPopulation, residualProcs, supervisorNamespaceProblems, vmPidProblem, type PidNsBinding } from "./pidns.ts";
import { childSide, channelProblems, newKey, queueChannel, supervisorSide, type Msg } from "./handshake.ts";
import { httpGetBody } from "./loopback-http.ts";
import { finalOutcome, NOT_RUN, removalVerdict, type RemovalVerdict } from "./verdict.ts";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Sdk = typeof import("@boxlite-ai/boxlite");
type Step = { name: string; ok: boolean; ms: number; detail?: Json; error?: Json };
type PhaseFile = { ok: boolean; steps: Step[]; verified?: boolean; error?: Json };
type Owned = { runId: string; boxId: string; name: string; token: string; pid?: number; startedAt?: string; hostPort?: number };
type Ctx = { home: string; runId: string; ev: string; work: string; boxHome: string; key: string; pidNs: string };

const GUEST_PORT = 8080;
const BOX_NAME = "m0-issue1-lifecycle";
const LOOPBACK_V4 = "tcp:0100007F"; // 127.0.0.1 as shown by /proc/net/tcp
const PHASE_TIMEOUT_MS = { create: 480_000, reattach: 120_000, remove: 120_000, cleanup: 120_000 } as const;
type PhaseName = keyof typeof PHASE_TIMEOUT_MS;

// ------------------------------------------------------------------ helpers --

function errJson(e: unknown): Json {
  if (!(e instanceof Error)) return String(e);
  const o: { [k: string]: Json } = { name: e.name, message: e.message.slice(0, 2000) };
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") o.code = code;
  return o;
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const readOr = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return null;
  }
};

/**
 * LISTEN sockets for a TCP port, as "tcp:<hexaddr>" / "tcp6:<hexaddr>". A table that cannot be
 * read or parsed is an ERROR, never an empty table. Only a missing /proc/net/tcp6 (kernel
 * without IPv6) is accepted as "no IPv6 listeners".
 */
function listenersOnPort(port: number): string[] {
  const out: string[] = [];
  for (const [file, label, optional] of [["/proc/net/tcp", "tcp", false], ["/proc/net/tcp6", "tcp6", true]] as const) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if (optional && (e as { code?: string }).code === "ENOENT") continue;
      throw new Error(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const lines = text.split("\n");
    assert(/^\s*sl\s+local_address/.test(lines[0] ?? ""), `${file} has an unexpected format`);
    for (const line of lines.slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const [addr, hexPort] = (cols[1] ?? "").split(":");
      if (cols[3] === "0A" && addr && hexPort && parseInt(hexPort, 16) === port) out.push(`${label}:${addr}`);
    }
  }
  return out;
}

/** Serving requires a non-empty, loopback-only listener set. */
function assertLoopbackListener(port: number): void {
  const l = listenersOnPort(port);
  assert(l.length > 0, `no host LISTEN socket for port ${port}`);
  assert(l.every((x) => x === LOOPBACK_V4), `host port ${port} listens beyond 127.0.0.1: ${l.join(",")}`);
}

/** Retries `fn` until it returns or `totalMs` passes (deadline-scoped; nothing is left running). */
async function pollUntil<T>(label: string, totalMs: number, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + totalMs;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (Date.now() >= deadline) throw new Error(`${label}: not ready after ${totalMs}ms: ${e instanceof Error ? e.message : String(e)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function listTree(root: string, max = 200): Json {
  const out: Json[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= max) return;
      const p = join(dir, ent.name);
      const st = lstatSync(p);
      out.push({ path: p.slice(root.length), type: ent.isDirectory() ? "dir" : ent.isFile() ? "file" : ent.isSocket() ? "socket" : "other", bytes: st.isFile() ? st.size : 0 });
      if (ent.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out;
}

const compiled = Bun.main.startsWith("/$bunfs/");
const fixtureRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// ------------------------------------------------- run identity / ownership --

function assertPrivateDir(p: string): void {
  const st = lstatSync(p); // lstat: a symlink is rejected, never followed
  assert(st.isDirectory() && !st.isSymbolicLink(), `${p} is not a real directory`);
  assert(st.uid === process.getuid?.() && (st.mode & 0o777) === 0o700, `${p} is not an owned 0700 directory`);
}

function assertOwnedFile(p: string): void {
  const st = lstatSync(p);
  assert(st.isFile() && !st.isSymbolicLink() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0, `${p} is not a private regular file`);
}

/**
 * Validate that `home` is a supervisor-issued private run directory matching `runId`. A phase child must also
 * prove it runs in the PID namespace bound into run.json, as a direct child of that run's PID 1 supervisor,
 * so the SDK can never be reached from the host PID namespace through the internal `--phase` entry.
 */
function openRun(home: string, runId: string, role: "supervisor" | "phase"): Ctx {
  assert(/^[0-9a-f]{32}$/.test(runId), "run identity missing or malformed");
  assert(isAbsolute(home) && basename(home).startsWith("mf1-"), "unexpected run directory name");
  assert(realpathSync(dirname(home)) === realpathSync(tmpdir()), "run directory is not directly under the temp directory");
  for (const d of [home, join(home, "ev"), join(home, "work"), join(home, "bl")]) assertPrivateDir(d);
  assertOwnedFile(join(home, "run.json"));
  const run = JSON.parse(readFileSync(join(home, "run.json"), "utf8")) as { runId?: string; pidNs?: unknown; initStartTicks?: unknown; key?: unknown };
  assert(run.runId === runId, "run identity mismatch");
  assert(typeof run.key === "string" && /^[0-9a-f]{64}$/.test(run.key), "run identity carries no handshake key");
  assert(typeof run.pidNs === "string", "run identity carries no PID namespace binding");
  if (role === "phase") {
    const bound: PidNsBinding | null = typeof run.initStartTicks === "number" ? { pidNs: run.pidNs, initStartTicks: run.initStartTicks } : null;
    const problems = phaseNamespaceProblems(readNsFacts(), bound);
    assert(problems.length === 0, `PID namespace verification failed: ${problems.join("; ")}`);
  }
  return { home, runId, ev: join(home, "ev"), work: join(home, "work"), boxHome: join(home, "bl"), key: run.key, pidNs: run.pidNs };
}

/**
 * Phase-child side of the supervisor handoff. Must complete BEFORE the native SDK is imported or any phase
 * evidence is written: an adopted or hand-started `--phase` has no live supervisor channel and stops here.
 */
async function childHandshake(c: Ctx, phase: string): Promise<void> {
  const problems = channelProblems({ hasSend: typeof process.send === "function", connected: process.connected === true });
  assert(problems.length === 0, problems.join("; "));
  const ch = queueChannel(
    (m: Msg) => {
      process.send?.(m);
    },
    (onMessage, onClose) => {
      process.on("message", onMessage);
      process.once("disconnect", onClose);
    },
  );
  await childSide(ch, { key: c.key, runId: c.runId, phase, pidNs: c.pidNs, childPid: process.pid });
  process.disconnect?.(); // never leave the channel fd for a detached VM to inherit
}

/** The durable record of the one box this run created. Null only if it was never recorded. */
function readOwned(c: Ctx): Owned | null {
  const p = join(c.ev, "owned.json");
  if (!existsSync(p)) return null;
  assertOwnedFile(p);
  const o = JSON.parse(readFileSync(p, "utf8")) as Owned;
  assert(o.runId === c.runId && /^[0-9A-Za-z]{26}$/.test(o.boxId) && /^[0-9a-f]{32}$/.test(o.token) && o.name === BOX_NAME, "owned.json does not match this run");
  assert(o.pid === undefined || (Number.isInteger(o.pid) && o.pid > 1), "owned.json pid invalid");
  assert(o.hostPort === undefined || (Number.isInteger(o.hostPort) && o.hostPort > 0 && o.hostPort < 65536), "owned.json hostPort invalid");
  return o;
}

function writeOwned(c: Ctx, o: Owned): void {
  const tmp = join(c.ev, ".owned.tmp");
  writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
  renameSync(tmp, join(c.ev, "owned.json"));
}

/** Supervisor-side, fail-closed wrappers: any read/parse error means "unknown" and "not verified". */
function ownedOrUnknown(c: Ctx): { owned: Owned | null; known: boolean } {
  try {
    return { owned: readOwned(c), known: true };
  } catch {
    return { owned: null, known: false };
  }
}
function needIdentity(o: Owned | null): Required<Owned> {
  assert(o && o.pid !== undefined && o.startedAt !== undefined && o.hostPort !== undefined, "owned box identity (id, pid, startedAt, host port) was not fully recorded");
  return o as Required<Owned>;
}

/**
 * Problems for the RECORDED identity only (never the DB row): the recorded VM pid (a namespace-local pid, so it
 * cannot name a host process) is alive, or a listener remains on the recorded host port. Identity that was never
 * recorded adds nothing here; the supervisor's namespace population check covers "anything else still running".
 */
function goneProblems(o: Owned | null): string[] {
  if (!o) return [];
  const p: string[] = [];
  if (o.pid !== undefined) {
    const v = vmPidProblem(o.pid);
    if (v) p.push(v);
  }
  if (o.hostPort !== undefined) {
    const l = listenersOnPort(o.hostPort);
    if (l.length > 0) p.push(`listener remains on host port ${o.hostPort}: ${l.join(",")}`);
  }
  return p;
}

/** Supervisor-side, fail-closed: an error while checking is a problem, never "gone". */
function identityProblems(o: Owned | null): string[] {
  try {
    return goneProblems(o);
  } catch (e) {
    return [`cannot verify recorded identity: ${e instanceof Error ? e.message : String(e)}`];
  }
}

// ------------------------------------------------------------ phase children --
// Run as `<exe> [script] --phase <name> <home>` with MF1_RUN_ID in the environment.

const steps: Step[] = [];
async function step<T>(name: string, fn: () => Promise<T>, detailOf?: (v: T) => Json): Promise<T> {
  const t0 = performance.now();
  try {
    const value = await fn();
    steps.push({ name, ok: true, ms: Math.round(performance.now() - t0), ...(detailOf ? { detail: detailOf(value) } : {}) });
    return value;
  } catch (e) {
    steps.push({ name, ok: false, ms: Math.round(performance.now() - t0), error: errJson(e) });
    throw e; // recorded, never swallowed: the phase fails
  }
}

type Box = NonNullable<Awaited<ReturnType<InstanceType<Sdk["JsBoxlite"]>["get"]>>>;
type Info = Awaited<ReturnType<Box["info"]>>;

/** Run a shell snippet in the guest; exit status must be exactly 0. */
async function sh(box: Box, script: string): Promise<string> {
  const r = await box.execSync("/bin/sh", ["-c", script]);
  assert(r.exitCode === 0 && !r.errorMessage, `guest sh exit ${r.exitCode} (${r.errorMessage ?? ""}) for: ${script.slice(0, 120)} stderr=${r.stderr.slice(0, 200)}`);
  return r.stdout;
}

/** The single resolved loopback publication in SDK metadata (only valid on an attached/started handle). */
function publishedLoopbackPort(info: Info): number {
  const ports = info.network?.publishedPorts;
  assert(ports && ports.length === 1, `expected exactly one resolved published port, got ${JSON.stringify(ports)}`);
  const p = ports[0];
  assert(p && p.hostIp === "127.0.0.1" && p.guestPort === GUEST_PORT && p.protocol === "tcp" && p.hostPort > 0, `unexpected published port ${JSON.stringify(p)}`);
  return p.hostPort;
}

/** Runtime-metadata identity check shared by reattach/remove; performs no exec and no get(). */
async function assertSameInstanceServing(rt: InstanceType<Sdk["JsBoxlite"]>, o: Required<Owned>): Promise<void> {
  const info = await rt.getInfo(o.boxId);
  assert(info && info.state.running, `box not running: ${JSON.stringify(info?.state)}`);
  assert(info.state.pid === o.pid && info.startedAt === o.startedAt, `different instance: pid ${info.state.pid} startedAt ${info.startedAt}`);
  assertLoopbackListener(o.hostPort);
  assert((await httpGetBody(o.hostPort)) === o.token, "token not served: VM restarted or responder died");
}

async function phaseCreate(sdk: Sdk, c: Ctx): Promise<void> {
  const rt = new sdk.JsBoxlite({ homeDir: c.boxHome });
  const token = randomBytes(16).toString("hex");
  const box = await step("create (image pull, detached, auto loopback port)", async () => {
    const b = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 256, detach: true, autoRemove: false, ports: [{ hostIp: "127.0.0.1", guestPort: GUEST_PORT, protocol: "tcp" }] }, BOX_NAME);
    writeOwned(c, { runId: c.runId, boxId: b.id, name: BOX_NAME, token }); // durable as soon as the id is known
    return b;
  });
  let owned: Owned = { runId: c.runId, boxId: box.id, name: BOX_NAME, token };
  if (!(await box.info()).state.running) await step("start", () => box.start());
  await step("started handle: running + pid/startedAt recorded", async () => {
    const i = await box.info(); // the started handle, not rt.getInfo
    assert(i.state.running && i.state.pid !== undefined && typeof i.startedAt === "string", `box not running: ${JSON.stringify(i.state)}`);
    owned = { ...owned, pid: i.state.pid, startedAt: i.startedAt };
    writeOwned(c, owned);
    return i;
  }, (i) => ({ state: i.state as unknown as Json, startedAt: i.startedAt ?? null }));
  const hostPort = await step("started handle: resolved loopback-only host port", async () => {
    const port = publishedLoopbackPort(await box.info());
    owned = { ...owned, hostPort: port };
    writeOwned(c, owned);
    assertLoopbackListener(port);
    return port;
  }, (port) => ({ hostPort: port }));

  await step("exec: success", async () => {
    const r = await box.execSync("/bin/echo", ["hello-from-guest"]);
    assert(r.exitCode === 0 && r.stdout === "hello-from-guest\n", `unexpected ${JSON.stringify(r)}`);
  });
  await step("exec: exit status 7 is reported exactly", async () => {
    const r = await box.execSync("/bin/sh", ["-c", "exit 7"]);
    assert(r.exitCode === 7, `expected exitCode 7, got ${r.exitCode}`);
  });
  await step("exec: missing command via guest shell reports 127", async () => {
    const r = await box.execSync("/bin/sh", ["-c", "/no/such/binary"]);
    assert(r.exitCode === 127, `expected exitCode 127, got ${r.exitCode}`);
  });

  await step("file transfer under /root (rootfs, not a mount): sha256 strict", async () => {
    await sh(box, "test -d /root && ! grep -q ' /root' /proc/mounts && mkdir -p /root/mf1");
    const payload = Buffer.from(`manyforge m0 payload ${"x".repeat(4096)}\n`);
    const inPath = join(c.work, "in.txt");
    const outPath = join(c.work, "out.txt");
    writeFileSync(inPath, payload);
    await box.copyIn(inPath, "/root/mf1/in.txt");
    assert((await sh(box, "sha256sum /root/mf1/in.txt")).startsWith(sha256(payload)), "guest sha256 of copied-in file differs");
    await sh(box, "tr a-z A-Z < /root/mf1/in.txt > /root/mf1/out.txt");
    await box.copyOut("/root/mf1/out.txt", outPath);
    const expected = Buffer.from(payload.toString().toUpperCase());
    assert(sha256(readFileSync(outPath)) === sha256(expected), "copied-out bytes differ from expected transform");
    return { bytes: payload.length, sha256Out: sha256(expected) };
  }, (v) => v);

  await step("port forward: guest responder (busybox nc) reachable via 127.0.0.1 only", async () => {
    // The host listener was verified loopback-only above, before any guest listener existed.
    await sh(
      box,
      `printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: ${token.length + 1}\\r\\nConnection: close\\r\\n\\r\\n${token}\\n' > /root/mf1/resp.txt && printf '#!/bin/sh\\ncat /root/mf1/resp.txt\\n' > /root/mf1/h.sh && chmod +x /root/mf1/h.sh`,
    );
    await sh(box, `setsid /bin/busybox nc -ll -p ${GUEST_PORT} -e /root/mf1/h.sh </dev/null >/dev/null 2>&1 &`);
    assert((await pollUntil("host->guest http", 20_000, () => httpGetBody(hostPort))) === token, "unexpected HTTP body");
    assertLoopbackListener(hostPort);
  });

  await step("observe VM helper for the SDK-reported pid only (informational)", async () => {
    const pid = needIdentity(owned).pid;
    const maps = new Set<string>();
    for (const line of (readOr(`/proc/${pid}/maps`) ?? "").split("\n")) if (line.includes("/")) maps.add(line.slice(line.indexOf("/")));
    let exe: string | null = null;
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {
      // not readable: evidence only
    }
    return { pid, exe, mappedFiles: [...maps].sort().slice(0, 60), boxHomeTree: listTree(c.boxHome) };
  }, (v) => v);
  // exit WITHOUT shutdown (caller): the detached VM must outlive this process
}

async function phaseReattach(sdk: Sdk, c: Ctx): Promise<void> {
  const o = needIdentity(readOwned(c));
  const rt = new sdk.JsBoxlite({ homeDir: c.boxHome }); // lock acquired: the creator process is gone
  await step("same instance running and serving BEFORE any exec (no implicit start)", () => assertSameInstanceServing(rt, o));
  await step("get + exec; published metadata unchanged after attach", async () => {
    const b = await rt.get(o.boxId);
    assert(b, "get() returned null for existing box");
    const r = await b.execSync("/bin/echo", ["reattached"]);
    assert(r.exitCode === 0 && r.stdout === "reattached\n", `unexpected ${JSON.stringify(r)}`);
    assert(publishedLoopbackPort(await b.info()) === o.hostPort, "published host port changed after attach");
    assertLoopbackListener(o.hostPort);
  });
  await step("missing box: get() is null, remove() is not_found", async () => {
    assert((await rt.get("m0-no-such-box")) === null, "get(missing) did not return null");
    const err = await rt.remove("m0-no-such-box").then(() => null, (e: unknown) => e);
    assert(err !== null, "remove(missing) did not fail");
    assert(sdk.errorCode(err) === "not_found", `remove(missing) code ${String(sdk.errorCode(err))}: ${err instanceof Error ? err.message : String(err)}`);
  });
  // exit WITHOUT shutdown: the VM must keep running
}

async function phaseRemove(sdk: Sdk, c: Ctx): Promise<boolean> {
  const o = needIdentity(readOwned(c));
  const rt = new sdk.JsBoxlite({ homeDir: c.boxHome });
  await step("still the same instance and serving after two process generations", () => assertSameInstanceServing(rt, o));
  await step("stop + remove (non-force) via this runtime; verified by pid and listener, not by the row", async () => {
    const box = await rt.get(o.boxId);
    assert(box, "box missing");
    await box.stop();
    const stopped = await rt.getInfo(o.boxId);
    assert(stopped && !stopped.state.running, `box still running after stop: ${JSON.stringify(stopped?.state)}`);
    await rt.remove(o.boxId, false);
    assert((await rt.getInfo(o.boxId)) === null && (await rt.listInfo()).length === 0, "box row still present after remove");
    assert(!(await httpGetBody(o.hostPort).then(() => true, () => false)), "published port still answers");
    await pollUntil("VM gone", 10_000, async () => {
      const p = goneProblems(o);
      assert(p.length === 0, p.join("; "));
    });
  });
  await step("runtime shutdown", () => rt.shutdown(10));
  return goneProblems(o).length === 0;
}

/** Run a step but keep going on failure (cleanup is best effort; the verdict comes from evidence). */
async function attempt(name: string, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await step(name, fn);
    return true;
  } catch {
    return false; // already recorded as a failed step
  }
}

/**
 * SDK cleanup of ONLY the recorded box via stop + non-force remove; refuses to touch anything else. No
 * force-remove fallback (it signals a numeric pid; see header). Verified only by recorded-pid + listener evidence
 * here, and again independently by the supervisor together with the private namespace population.
 */
async function phaseCleanup(sdk: Sdk, c: Ctx): Promise<boolean> {
  const o = readOwned(c);
  const rt = new sdk.JsBoxlite({ homeDir: c.boxHome });
  const present = (await rt.listInfo()).map((i) => i.id);
  if (!o) {
    assert(present.length === 0, `no owned box was recorded but boxes exist (${present.join(",")}); NOT removed (unknown identity)`);
    await step("nothing was created (no owned box, runtime empty)", async () => undefined);
    return true;
  }
  const unknown = present.filter((id) => id !== o.boxId);
  assert(unknown.length === 0, `unexpected boxes present (${unknown.join(",")}); NOT removed`);
  if (present.includes(o.boxId)) {
    await attempt(`stop recorded box ${o.boxId} only (SDK)`, async () => {
      const b = await rt.get(o.boxId);
      if (b) await b.stop();
    });
    await attempt(`non-force remove recorded box ${o.boxId} only (SDK)`, () => rt.remove(o.boxId, false));
  }
  const rows = (await rt.listInfo()).length;
  const problems = [...(rows > 0 ? [`${rows} box row(s) remain`] : []), ...goneProblems(o)]; // a missing row proves nothing (rt_impl.rs L1321-L1374)
  steps.push({ name: "verify gone by rows + recorded pid + listener", ok: problems.length === 0, ms: 0, detail: problems });
  if (problems.length === 0) await rt.shutdown(10);
  return problems.length === 0;
}

async function runPhaseChild(argv: string[]): Promise<never> {
  const [, name, home] = argv;
  const file: PhaseFile = { ok: false, steps };
  let ev = "";
  try {
    assert(name === "create" || name === "reattach" || name === "remove" || name === "cleanup", "unknown phase");
    assert(typeof home === "string", "missing run directory");
    const c = openRun(home, process.env.MF1_RUN_ID ?? "", "phase"); // also verifies PID namespace binding
    await childHandshake(c, name); // live supervisor handoff; nothing is written to the run before it succeeds
    ev = c.ev;
    const sdk = await import("@boxlite-ai/boxlite");
    if (name === "create") await phaseCreate(sdk, c);
    else if (name === "reattach") await phaseReattach(sdk, c);
    else file.verified = name === "remove" ? await phaseRemove(sdk, c) : await phaseCleanup(sdk, c);
    file.ok = true;
  } catch (e) {
    file.error = errJson(e);
  }
  if (ev) writeFileSync(join(ev, `${name}.json`), JSON.stringify(file), { mode: 0o600 });
  else console.error(`invalid internal phase invocation: ${JSON.stringify(file.error)}`);
  // create/reattach exit WITHOUT runtime shutdown by design.
  process.exit(file.ok ? 0 : ev ? 1 : 2);
}

// ---------------------------------------------------------------- supervisor --

type Outcome = { ok: boolean; file: PhaseFile | null; exit: { code: number | null; signal: string | null; timedOut: boolean; spawnFailed: boolean }; handshake: { ok: boolean; error?: Json }; logTail: string };

let current: { child: ChildProcess; name: PhaseName } | undefined;
let interrupted: "SIGINT" | "SIGTERM" | undefined;

/** Spawn one OWNED phase child with a single timer, and resolve only at `close` or a confirmed spawn failure. */
function runPhase(name: PhaseName, c: Ctx): Promise<Outcome> {
  const outFd = openSync(join(c.ev, `${name}.log`), "w", 0o600); // files, not pipes: a detached VM may inherit fds
  const base = compiled ? [process.execPath] : [process.execPath, fileURLToPath(import.meta.url)];
  // stdout/stderr go to files (a detached VM may inherit fds); the only extra channel is a bounded IPC handshake
  // that the child closes before it imports the SDK.
  const child = spawn(base[0] ?? process.execPath, [...base.slice(1), "--phase", name, c.home], { stdio: ["ignore", outFd, outFd, "ipc"], serialization: "json", env: { ...process.env, MF1_RUN_ID: c.runId } });
  closeSync(outFd);
  current = { child, name };
  const handshake: Promise<{ ok: boolean; error?: Json }> =
    child.pid === undefined
      ? Promise.resolve({ ok: false, error: "spawn failed before a pid existed" })
      : supervisorSide(
          queueChannel(
            (m: Msg) => {
              child.send(m);
            },
            (onMessage, onClose) => {
              child.on("message", onMessage);
              child.once("disconnect", onClose);
            },
          ),
          { key: c.key, runId: c.runId, phase: name, pidNs: c.pidNs, childPid: child.pid },
        ).then(
          () => {
            if (child.connected) child.disconnect();
            return { ok: true };
          },
          (e: unknown) => ({ ok: false, error: errJson(e) }), // child stays unauthorised and exits on its own timeout
        );
  return new Promise((resolveOutcome) => {
    let timedOut = false;
    let settled = false;
    const settle = (code: number | null, signal: string | null, spawnFailed: boolean, err?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current = undefined;
      void handshake.then((hs) => {
        let file: PhaseFile | null = null;
        try {
          file = JSON.parse(readFileSync(join(c.ev, `${name}.json`), "utf8")) as PhaseFile;
        } catch {
          // child died before writing: reported via exit/logTail
        }
        if (err !== undefined) file = { ok: false, steps: [], error: errJson(err) };
        resolveOutcome({ ok: !spawnFailed && hs.ok && code === 0 && file?.ok === true, file, exit: { code, signal, timedOut, spawnFailed }, handshake: hs, logTail: (readOr(join(c.ev, `${name}.log`)) ?? "").slice(-3000) });
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL"); // our own child only; we still wait for `close`
    }, PHASE_TIMEOUT_MS[name]);
    child.once("error", (e) => {
      // 'error' after a successful spawn (e.g. kill failure) is NOT a join: keep waiting for `close`.
      if (child.pid === undefined) settle(null, null, true, e);
    });
    child.once("close", (code, signal) => settle(code, signal, false));
  });
}

function hostFacts(): { [k: string]: Json } {
  const kvm = (() => {
    try {
      const st = statSync("/dev/kvm");
      return { mode: (st.mode & 0o7777).toString(8), uid: st.uid, gid: st.gid };
    } catch {
      return null;
    }
  })();
  const os = Object.fromEntries((readOr("/etc/os-release") ?? "").split("\n").filter((l) => /^(ID|VERSION_ID)=/.test(l)).map((l) => [l.split("=")[0] ?? "", (l.split("=")[1] ?? "").replaceAll('"', "")]));
  return {
    os,
    uid: process.getuid?.() ?? null,
    kvmNode: kvm,
    apparmorRestrictUnprivilegedUserns: readOr("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"),
    maxUserNamespaces: readOr("/proc/sys/user/max_user_namespaces"),
  };
}

const allSteps: Step[] = [];
let isolation: Json = null; // PID-namespace facts, recorded even when preflight fails
const resultPath = process.env.KVM_RESULT_PATH ?? join(compiled ? process.cwd() : fixtureRoot, "out", compiled ? "kvm-lifecycle-compiled-result.json" : "kvm-lifecycle-result.json");

function finish(code: number, extra: { [k: string]: Json } = {}): never {
  const doc: { [k: string]: Json } = {
    schema: "manyforge-m0-issue1-kvm-lifecycle/4",
    mode: compiled ? "compiled" : "source",
    ok: code === 0,
    exitCode: code,
    bun: process.versions.bun ?? null,
    boxlite: sdkPackage.version,
    guestImage: GUEST_IMAGE,
    kernel: readOr("/proc/sys/kernel/osrelease"),
    host: hostFacts(),
    isolation,
    steps: allSteps as unknown as Json,
    ...extra,
  };
  try {
    mkdirSync(dirname(resultPath), { recursive: true });
    writeFileSync(resultPath, JSON.stringify(doc, null, 2) + "\n");
  } catch (e) {
    console.error(`warning: could not write ${resultPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  console.log(JSON.stringify(doc, null, 2));
  process.exit(code);
}

function record(name: PhaseName, o: Outcome): void {
  for (const s of o.file?.steps ?? []) allSteps.push({ ...s, name: `${name}: ${s.name}` });
  if (!o.ok) {
    allSteps.push({ name: `${name}: phase`, ok: false, ms: 0, error: { exit: o.exit, handshake: o.handshake, error: o.file?.error ?? null, logTail: o.logTail } as unknown as Json });
    console.error(`FAIL ${name} (exit ${o.exit.code}${o.exit.timedOut ? ", timed out" : ""}${o.exit.spawnFailed ? ", spawn failed" : ""}): ${JSON.stringify(o.file?.error ?? o.logTail.slice(-300))}`);
  } else if (name === "remove" || name === "cleanup") {
    // The worker's exit code is only a claim: PASS/FAIL for these phases is printed by judge() after the
    // supervisor's own independent verification.
    console.error(`phase ${name} exited 0; independent verification pending`);
  } else {
    console.error(`PASS ${name}`);
  }
}

function preflightFailures(): string[] {
  const f: string[] = [];
  const nsFacts = readNsFacts();
  isolation = { pidNamespace: nsFacts as unknown as Json };
  for (const m of supervisorNamespaceProblems(nsFacts)) f.push(`PID namespace isolation: ${m} (start via scripts/pidns-launch.sh; no fallback is attempted)`);
  if (process.platform !== "linux") f.push(`platform is ${process.platform}; Linux is required`);
  if (process.arch !== "x64") f.push(`arch is ${process.arch}; x64 is required`);
  if (process.versions.bun !== EXPECTED_BUN_VERSION) f.push(`Bun ${process.versions.bun ?? "(not Bun)"}; pinned version is ${EXPECTED_BUN_VERSION}`);
  if (sdkPackage.version !== EXPECTED_BOXLITE_VERSION) f.push(`@boxlite-ai/boxlite ${sdkPackage.version} installed; pinned version is ${EXPECTED_BOXLITE_VERSION} (run bun install --frozen-lockfile)`);
  try {
    closeSync(openSync("/dev/kvm", constants.O_RDWR));
  } catch (e) {
    f.push(`cannot open /dev/kvm read-write (${(e as { code?: string }).code ?? "unknown"}): hardware virtualisation is unavailable or not permitted for this user. No fallback is attempted.`);
  }
  return f;
}

async function supervise(): Promise<never> {
  const failures = preflightFailures();
  if (failures.length > 0) {
    for (const m of failures) console.error(`PREFLIGHT FAIL: ${m}`);
    allSteps.push({ name: "preflight", ok: false, ms: 0, error: failures });
    finish(2, { reason: "preflight" });
  }
  allSteps.push({ name: "preflight", ok: true, ms: 0 });

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      interrupted = sig;
      if (current && current.name !== "cleanup") current.child.kill("SIGKILL"); // owned child only; cleanup is bounded and left to finish
    });
  }

  const nsFacts = readNsFacts(); // already verified by preflight; bind this run to exactly this namespace and PID 1
  assert(nsFacts.pidNs !== null && nsFacts.pid1StartTicks !== null, "PID namespace identity unreadable");
  const home = mkdtempSync(join(tmpdir(), "mf1-")); // private (0700), short for unix-socket limits
  const runId = randomBytes(16).toString("hex");
  for (const d of ["ev", "work", "bl"]) mkdirSync(join(home, d), { mode: 0o700 });
  writeFileSync(join(home, "run.json"), JSON.stringify({ runId, pidNs: nsFacts.pidNs, initStartTicks: nsFacts.pid1StartTicks, key: newKey() }), { mode: 0o600 });
  const c = openRun(home, runId, "supervisor");

  // Two SEPARATE verdicts: only an independently verified PRIMARY remove can make the run pass. The recovery
  // cleanup (run only when the primary was not verified) can show that resources are gone, never that the run passed.
  let ok = true;
  let primary: RemovalVerdict = NOT_RUN;
  let recovery: RemovalVerdict | null = null;
  try {
    const created = await runPhase("create", c);
    record("create", created);
    ok = created.ok;
    if (ok && !interrupted) {
      const re = await runPhase("reattach", c);
      record("reattach", re);
      ok = re.ok;
    }
    if (ok && !interrupted) {
      const rm = await runPhase("remove", c);
      record("remove", rm);
      ok = rm.ok;
      primary = await judge("remove", rm, c);
    }
  } finally {
    if (!primary.verified) {
      const k = await runPhase("cleanup", c);
      record("cleanup", k);
      recovery = await judge("cleanup", k, c);
    }
  }
  const outcome = finalOutcome({ interrupted, phasesOk: ok, primary, recovery });
  const owned = ownedOrUnknown(c).owned;
  const residual = residualProcs(readPopulation(), process.pid).map(describeProc);
  if (!outcome.homePreserved) rmSync(home, { recursive: true, force: true });
  if (outcome.homePreserved) console.error(`removal could not be verified (${(recovery ?? primary).problems.join("; ")}); private run directory PRESERVED at ${home}${owned ? ` (box ${owned.boxId}, vm pid ${owned.pid ?? "unknown"})` : ""}`);
  if (recovery?.containedByNamespaceTeardown || primary.containedByNamespaceTeardown) console.error(`residual processes in the private PID namespace (${residual.join(", ")}) will be killed by namespace teardown: containment only, NOT SDK cleanup success`);
  console.error(outcome.pass ? "RESULT PASS (primary remove independently verified)" : `RESULT FAIL (cleanup nature: ${outcome.nature})`);
  finish(outcome.exitCode, {
    cleanup: {
      nature: outcome.nature,
      primaryRemove: { verified: primary.verified, problems: primary.problems, containedByNamespaceTeardown: primary.containedByNamespaceTeardown },
      recoveryCleanup: recovery === null ? null : { verified: recovery.verified, problems: recovery.problems, containedByNamespaceTeardown: recovery.containedByNamespaceTeardown },
      residualProcesses: residual,
      homePreserved: outcome.homePreserved ? home : null,
      ownedBoxId: owned?.boxId ?? null,
      vmPid: owned?.pid ?? null,
    },
    ...(interrupted ? { reason: interrupted } : {}),
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll the private namespace until only this supervisor (and inert zombies) remain, or the deadline. Read-only: signals nothing. */
async function settleNamespace(totalMs = 10_000): Promise<string[]> {
  const deadline = Date.now() + totalMs;
  for (;;) {
    const problems = quiescenceProblems(readPopulation(), process.pid);
    if (problems.length === 0 || Date.now() >= deadline) return problems;
    await sleep(250);
  }
}

/** Trust a phase child only together with our own independent evidence (recorded pid, listener, namespace population; never the row). */
async function judge(name: PhaseName, o: Outcome, c: Ctx): Promise<RemovalVerdict> {
  const t0 = performance.now();
  const { owned, known } = ownedOrUnknown(c);
  const namespaceProblems = await settleNamespace();
  const v = removalVerdict({ phaseOk: o.ok, workerVerified: o.file?.verified, ownedKnown: known, identityProblems: known ? identityProblems(owned) : [], namespaceProblems });
  allSteps.push({ name: `supervisor: independent removal check after ${name}`, ok: v.verified, ms: Math.round(performance.now() - t0), detail: { problems: v.problems } });
  if (name === "remove") console.error(v.verified ? "PASS remove (independently verified)" : `FAIL remove: not independently verified (${v.problems.join("; ")})`);
  else console.error(v.verified ? "recovery cleanup verified the recorded box gone; this does NOT make the run pass" : `FAIL recovery cleanup not verified (${v.problems.join("; ")})`);
  return v;
}

// -------------------------------------------------------------------- entry --

const args = process.argv.slice(2);
if (args[0] === "--phase") await runPhaseChild(args);
else if (args.length > 0) {
  console.error("this probe takes no arguments");
  process.exit(2);
} else await supervise();
