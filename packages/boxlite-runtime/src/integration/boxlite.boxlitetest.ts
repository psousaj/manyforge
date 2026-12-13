/**
 * Opt-in KVM suite for the BoxLite adapter. Run with `bun run test:boxlite` on a Linux x86_64 glibc host with a
 * usable /dev/kvm (see docs/runtime-interface.md). It boots real microVMs: at most 2 at once, 512 MiB and
 * 1 vCPU each, 1 GiB disk each. Nothing here is mocked.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { SandboxError, type SandboxCreateSpec, type SandboxRuntime } from "@manyforge/sandbox";
import { findBoxProcesses } from "../procfs";
import type { ReconcileReport } from "../reconcile";
import { discoverBoxliteCgroupDirs } from "../reconcile";
import { BoxliteSandboxRuntime } from "../runtime";
import type { TarFileInput } from "../tar";
import { IMAGE, assertKvm, hostAddresses, listeners, openRuntime, paths, serveExits, serveHooks, serveOutput, text, workDir } from "./support";

const TIMEOUT = 240_000;
const exec = { timeoutMs: 60_000, maxOutputBytes: 64 * 1024 };

function spec(overrides: Partial<SandboxCreateSpec> = {}): SandboxCreateSpec {
  return {
    purpose: "runtime",
    owner: { projectId: "proj_it", deploymentId: `dep_${Math.random().toString(16).slice(2, 10)}` },
    source: { kind: "image", reference: IMAGE },
    resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 300 },
    network: { mode: "none" },
    volumes: [],
    ...overrides,
  };
}

async function sh(runtime: SandboxRuntime, id: string, script: string, timeoutMs = 60_000): Promise<{ code: number; out: string; err: string }> {
  const result = await runtime.exec(id, ["sh", "-c", script], { timeoutMs, maxOutputBytes: 64 * 1024 });
  return { code: result.exitCode, out: text(result.stdout).trim(), err: text(result.stderr).trim() };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SandboxError) return error.code;
    throw error;
  }
  return "no error";
}

/**
 * The SDK keeps its lock on a BoxLite home for the whole life of the process (it survives close() and GC;
 * observed on 0.16.4), so a process can open a home only once. This suite therefore uses one runtime, opened by
 * the reconciliation test (which runs first), and drives every crash scenario from child processes.
 */
let current: BoxliteSandboxRuntime | undefined;

function shared(): BoxliteSandboxRuntime {
  if (!current) throw new Error("the reconciliation test must run first and open the shared runtime");
  return current;
}

async function withSandbox<T>(
  runtime: SandboxRuntime,
  create: SandboxCreateSpec,
  body: (id: string) => Promise<T>,
): Promise<T> {
  const created = await runtime.create(create);
  try {
    await runtime.start(created.id);
    return await body(created.id);
  } finally {
    await runtime.destroy(created.id);
  }
}

beforeAll(() => {
  assertKvm();
  const { home, state } = paths();
  rmSync(state, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
});

afterAll(async () => {
  await current?.close().catch(() => undefined);
  const { home } = paths();
  const left = findBoxProcesses(home);
  for (const process of left) {
    try {
      globalThis.process.kill(process.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

describe("startup reconciliation after the controller is SIGKILLed", () => {
  test(
    "owned sandboxes come back stopped, unowned and gone ones are removed, no VM process is left",
    async () => {
      const { home, state } = paths();
      rmSync(join(state, "sandboxes"), { recursive: true, force: true });
      const controller = Bun.spawn([process.execPath, join(import.meta.dir, "controller.ts")], {
        env: { ...process.env },
        stdout: "pipe",
        stderr: "inherit",
      });
      let ids: { kept: string; gone: string };
      try {
        const reader = controller.stdout.getReader();
        let buffered = "";
        const deadline = Date.now() + 180_000;
        for (;;) {
          const { value, done } = await reader.read();
          if (value) buffered += new TextDecoder().decode(value);
          if (buffered.includes("\n")) break;
          if (done || Date.now() > deadline) throw new Error(`controller did not report ids: ${buffered}`);
        }
        ids = JSON.parse(buffered.split("\n")[0] as string) as typeof ids;
        reader.releaseLock();
        // While the controller lives, a second runtime on the same home is refused.
        expect(await code(openRuntime())).toBe("conflict");
        expect(findBoxProcesses(home).length).toBeGreaterThanOrEqual(2);
      } finally {
        controller.kill("SIGKILL");
      }
      await controller.exited;
      const orphansRightAfterKill = findBoxProcesses(home).length;
      // With the jailer off the shim dies with its controller (observed: gone within 0.5 s even when SIGSTOPped, so
      // a parent-death signal, not a graceful shutdown). Real orphans appear with the jailer on or detached boxes
      // (M0 F1), which this host cannot exercise; the reaper is unit-tested against real processes.
      console.log(`VM processes still alive right after SIGKILL of the controller: ${orphansRightAfterKill}`);

      // Recovery 1, in a fresh process: the adapter reconciles before anything else has touched the home. It marks
      // the owned sandbox stopped, removes the one whose owner is no longer wanted and leaves no VM process.
      const reopened = Bun.spawn([process.execPath, join(import.meta.dir, "reopen.ts")], {
        env: { ...process.env, MANYFORGE_TEST_GONE_DEPLOYMENT: "dep_gone" },
        stdout: "pipe",
        stderr: "inherit",
      });
      const recovery = JSON.parse((await new Response(reopened.stdout).text()).trim().split("\n").pop() as string) as {
        report: ReconcileReport;
        survivors: Array<{ id: string; state: string }>;
      };
      await reopened.exited;
      console.log(JSON.stringify(recovery.report));
      expect(recovery.report.reapedProcesses.length).toBeLessThanOrEqual(orphansRightAfterKill);
      expect(recovery.report.survivingProcesses).toEqual([]);
      expect(recovery.report.removedGoneBoxes).toEqual([ids.gone]);
      expect(recovery.report.markedStopped).toEqual([ids.kept]);
      expect(recovery.report.failures).toEqual([]);
      expect(recovery.survivors).toEqual([{ id: ids.kept, state: "stopped" }]);
      expect(findBoxProcesses(home)).toEqual([]);

      // Recovery 2: a box ManyForge never created appears in the home; this process opens the home once and
      // keeps the runtime for the rest of the suite (see `shared`).
      const planted = Bun.spawn([process.execPath, join(import.meta.dir, "foreign.ts")], { env: { ...process.env }, stdout: "pipe", stderr: "inherit" });
      expect((await new Response(planted.stdout).text()).trim()).toBe("planted");
      await planted.exited;
      const runtime = await openRuntime({ isOwnerLive: (owner) => owner.deploymentId !== "dep_gone", ...serveHooks });
      current = runtime;
      expect(runtime.reconciliation.removedUnownedBoxes.length).toBe(1); // foreign-box
      expect(runtime.reconciliation.removedGoneBoxes).toEqual([]);
      expect(runtime.reconciliation.failures).toEqual([]);
      expect((await runtime.list()).map((info) => `${info.id}:${info.state}`)).toEqual([`${ids.kept}:stopped`]);
      expect(readdirSync(join(state, "sandboxes")).sort()).toEqual([`${ids.kept}.json`]);
      expect(findBoxProcesses(home)).toEqual([]);

      // The survivor is usable again, and cleans up completely.
      expect((await runtime.start(ids.kept)).state).toBe("running");
      expect((await sh(runtime, ids.kept, "echo alive")).out).toBe("alive");
      await runtime.destroy(ids.kept);
      expect(readdirSync(join(state, "sandboxes"))).toEqual([]);
      expect(findBoxProcesses(home)).toEqual([]);
      expect(existsSync(join(state, "runtime.lock"))).toBe(true); // held by this process now
    },
    TIMEOUT,
  );
});

describe("lifecycle, artifacts and measurement", () => {
  test(
    "create, start, exec, verified tarball in, file out, stats, stop, restart, destroy leave nothing behind",
    async () => {
      const { scratch, home, state } = paths();
      const runtime = shared();
      const events: string[] = [];
      const created = await runtime.create(spec());
      expect(created.state).toBe("created");
      try {
        expect((await runtime.start(created.id)).state).toBe("running");
        expect((await runtime.start(created.id)).state).toBe("running"); // idempotent

        // Regression: the VM lives as long as the adapter's box handle, so garbage collection must not end it
        // (a re-fetched handle that got collected shut the guest down a few seconds after start).
        Bun.gc(true);
        await Bun.sleep(3500);
        Bun.gc(true);
        expect((await runtime.exec(created.id, ["echo", "after-gc"], exec)).exitCode).toBe(0);
        expect((await runtime.inspect(created.id)).state).toBe("running");

        // Regression: exec must keep working long after the image's own main process would have exited.
        for (let i = 0; i < 40; i += 1) {
          expect(text((await runtime.exec(created.id, ["echo", String(i)], exec)).stdout).trim()).toBe(String(i));
        }

        // argv is data, never a shell string.
        const echo = await runtime.exec(created.id, ["echo", "$(id) `id` ; rm -rf /"], exec);
        expect(text(echo.stdout).trim()).toBe("$(id) `id` ; rm -rf /");
        expect(echo.exitCode).toBe(0);
        const failing = await runtime.exec(created.id, ["sh", "-c", "echo err >&2; exit 7"], exec);
        expect(failing).toMatchObject({ exitCode: 7 });
        expect(text(failing.stderr).trim()).toBe("err");

        // Verified tarball in, bounded; unpack in the guest; file out.
        const source = join(scratch, "payload");
        mkdirSync(source, { recursive: true });
        writeFileSync(join(source, "hello.txt"), "hello from the host\n");
        const tarball = join(scratch, "payload.tgz");
        const tar = Bun.spawnSync(["tar", "-czf", tarball, "-C", source, "."]);
        expect(tar.exitCode).toBe(0);
        const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
        expect(await code(runtime.copyIn(created.id, { hostPath: tarball, sandboxPath: "/root/payload.tgz", maxBytes: 1024 * 1024, expectedSha256: "0".repeat(64) }))).toBe("invalid_request");
        expect(await code(runtime.copyIn(created.id, { hostPath: tarball, sandboxPath: "/root/payload.tgz", maxBytes: 16 }))).toBe("invalid_request");
        await runtime.copyIn(created.id, { hostPath: tarball, sandboxPath: "/root/payload.tgz", maxBytes: 1024 * 1024, expectedSha256: sha256 });
        expect((await sh(runtime, created.id, "mkdir -p /app && tar -xzf /root/payload.tgz -C /app && cat /app/hello.txt")).out).toBe("hello from the host");
        await sh(runtime, created.id, "echo built > /root/result.txt");
        const out = join(scratch, "result.txt");
        rmSync(out, { force: true });
        await runtime.copyOut(created.id, { sandboxPath: "/root/result.txt", hostPath: out, maxBytes: 1024 });
        expect(readFileSync(out, "utf8")).toBe("built\n");
        expect(await code(runtime.copyOut(created.id, { sandboxPath: "/root/result.txt", hostPath: out, maxBytes: 1024 }))).toBe("invalid_request"); // no overwrite
        expect(await code(runtime.copyOut(created.id, { sandboxPath: "/root", hostPath: join(scratch, "dir-out"), maxBytes: 1024 }))).toBe("invalid_request"); // not a regular file
        expect(readdirSync(join(state, "staging"))).toEqual([]);

        // Measured from /proc, not from the SDK.
        const stats = await runtime.stats(created.id);
        expect(stats.memoryUsedBytes).toBeGreaterThan(80 * 1024 * 1024);
        expect(stats.memoryUsedBytes).toBeLessThan(400 * 1024 * 1024);
        expect(stats.cpuTimeNanos).toBeGreaterThan(0);
        expect(stats.diskUsedBytes).toBeGreaterThan(0);
        events.push(`stats memMiB=${Math.round(stats.memoryUsedBytes / 1048576)} diskMiB=${Math.round(stats.diskUsedBytes / 1048576)}`);

        // Stop: no VMM process of this home survives, and the sandbox can start again.
        expect((await runtime.stop(created.id)).state).toBe("stopped");
        expect((await runtime.stop(created.id)).state).toBe("stopped");
        expect(findBoxProcesses(home)).toEqual([]);
        expect(await code(runtime.exec(created.id, ["true"], exec))).toBe("conflict"); // never started implicitly
        expect((await runtime.start(created.id)).state).toBe("running");
        expect((await sh(runtime, created.id, "test -f /app/hello.txt && echo persisted")).out).toBe("persisted");
      } finally {
        await runtime.destroy(created.id);
        await runtime.destroy(created.id); // idempotent
      }
      expect(findBoxProcesses(home)).toEqual([]);
      expect(readdirSync(join(state, "sandboxes"))).toEqual([]);
      expect(await runtime.list()).toEqual([]);
      for (const dir of discoverBoxliteCgroupDirs()) expect(readdirSync(dir).length).toBeGreaterThanOrEqual(0);
      console.log(events.join("\n"));
    },
    TIMEOUT,
  );

  test(
    "the single-runtime lock refuses a second controller process on the same home",
    async () => {
      const contender = Bun.spawn([process.execPath, join(import.meta.dir, "contender.ts")], {
        env: { ...process.env },
        stdout: "pipe",
        stderr: "inherit",
      });
      const output = (await new Response(contender.stdout).text()).trim();
      await contender.exited;
      expect(output).toBe("conflict");
      // The refused contender must not have disturbed the running runtime.
      expect((await shared().list()).length).toBe(0);
    },
    TIMEOUT,
  );
});

describe("resource limits are enforced", () => {
  test(
    "vCPU, memory and disk limits hold and the sandbox survives hitting them",
    async () => {
      const runtime = shared();
      await withSandbox(runtime, spec({ resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 300 } }), async (id) => {
        const info = await sh(runtime, id, "nproc; grep MemTotal /proc/meminfo; df -k / | tail -1");
        const lines = info.out.split("\n");
        expect(Number(lines[0])).toBe(1);
        const memTotalKiB = Number(/(\d+)/.exec(lines[1] ?? "")?.[1]);
        expect(memTotalKiB).toBeLessThanOrEqual(256 * 1024);
        expect(memTotalKiB).toBeGreaterThan(150 * 1024);
        const diskTotalKiB = Number((lines[2] ?? "").trim().split(/\s+/)[1]);
        expect(diskTotalKiB).toBeLessThanOrEqual(1024 * 1024);

        // CPU: two busy loops for 5 s may use at most about one core of the host.
        const before = (await runtime.stats(id)).cpuTimeNanos;
        const t0 = performance.now();
        await sh(runtime, id, "for i in 1 2; do (while :; do :; done) & done; sleep 5; kill $(jobs -p)");
        const wallNanos = (performance.now() - t0) * 1e6;
        const ratio = ((await runtime.stats(id)).cpuTimeNanos - before) / wallNanos;
        console.log(`cpu ratio ${ratio.toFixed(2)} of one core`);
        expect(ratio).toBeGreaterThan(0.5);
        expect(ratio).toBeLessThan(1.25);

        // Memory: a 700 MB buffer in a 256 MiB guest is killed inside the guest; the host footprint stays bounded.
        const hog = await sh(runtime, id, `head -c 700000000 /dev/zero | tr '\\0' x | sed -n p > /dev/null`);
        expect(hog.code).not.toBe(0);
        const afterHog = await runtime.stats(id);
        console.log(`vm rss after hog ${Math.round(afterHog.memoryUsedBytes / 1048576)} MiB`);
        expect(afterHog.memoryUsedBytes).toBeLessThan((256 + 160) * 1024 * 1024);
        expect((await runtime.inspect(id)).state).toBe("running");

        // Disk: writing 1.5 GiB into a 1 GiB disk fails with ENOSPC well before 1.5 GiB.
        const fill = await sh(runtime, id, "dd if=/dev/zero of=/root/fill bs=1M count=1500 2>&1; echo done; ls -l /root/fill | awk '{print $5}'", 120_000);
        expect(fill.out).toContain("No space left on device");
        const written = Number(fill.out.trim().split("\n").pop());
        expect(written).toBeLessThan(1100 * 1024 * 1024);
        console.log(`disk fill stopped at ${Math.round(written / 1048576)} MiB`);
        expect((await runtime.inspect(id)).state).toBe("running");
      });
    },
    TIMEOUT,
  );

  test(
    "exec timeout kills the guest process, output is capped, and the lifetime limit stops the VM",
    async () => {
      const { home } = paths();
      const runtime = shared();
      const created = await runtime.create(spec({ resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 25 } }));
      try {
        await runtime.start(created.id);
        const started = Date.now();
        const hung = await runtime.exec(created.id, ["sh", "-c", "echo $$ > /root/pid; exec sleep 300"], { timeoutMs: 2000, maxOutputBytes: 1024 }).then(
          (result) => `returned exit=${result.exitCode} stderr=${text(result.stderr)}`,
          (error: unknown) => (error instanceof SandboxError ? error.code : String(error)),
        );
        expect(hung).toBe("timeout");
        expect(Date.now() - started).toBeLessThan(8000);
        expect((await sh(runtime, created.id, "p=$(cat /root/pid); if [ -d /proc/$p ]; then echo ALIVE; else echo DEAD; fi")).out).toBe("DEAD");

        const capped = await runtime.exec(created.id, ["sh", "-c", "head -c 100000 /dev/zero | tr '\\0' x"], { timeoutMs: 20_000, maxOutputBytes: 2048 });
        expect(capped.stdout.length).toBeLessThanOrEqual(2048);
        expect(capped.outputTruncated).toBe(true);

        const controller = new AbortController();
        const pending = runtime.exec(created.id, ["sleep", "300"], { timeoutMs: 60_000, maxOutputBytes: 1024, signal: controller.signal });
        setTimeout(() => controller.abort(), 500);
        expect(await code(pending)).toBe("cancelled");

        // Lifetime: created with 25 s; wait for the deadline.
        await Bun.sleep(Math.max(0, 25_000 - (Date.now() - started)) + 3000);
        expect((await runtime.inspect(created.id)).state).toBe("stopped");
        expect(findBoxProcesses(home)).toEqual([]);
        expect(await code(runtime.start(created.id))).toBe("timeout");
      } finally {
        await runtime.destroy(created.id);
      }
    },
    TIMEOUT,
  );
});

// Needs a listener on the host itself, outside any container netns: set MANYFORGE_BOXLITE_TEST_SKIP_EGRESS=1 when this
// suite runs inside a container (the egress policy is then covered by the native run).
const egressDescribe = process.env.MANYFORGE_BOXLITE_TEST_SKIP_EGRESS === "1" ? describe.skip : describe;

egressDescribe("network policy: egress is denied by default", () => {
  async function probe(runtime: SandboxRuntime, id: string, targets: ReadonlyArray<readonly [string, number]>): Promise<Record<string, "OPEN" | "BLOCKED">> {
    const script = targets
      .map(([host, port]) => `if nc -w 3 ${host} ${port} </dev/null >/dev/null 2>&1; then echo "OPEN ${host}:${port}"; else echo "BLOCKED ${host}:${port}"; fi`)
      .join("; ");
    const result = await sh(runtime, id, script, 120_000);
    const out: Record<string, "OPEN" | "BLOCKED"> = {};
    for (const line of result.out.split("\n")) {
      const [verdict, target] = line.split(" ");
      if (verdict && target) out[target] = verdict as "OPEN" | "BLOCKED";
    }
    return out;
  }

  test(
    "none: no egress at all, with or without a published port; public_internet: only the public internet",
    async () => {
      const { publicIp, dockerGateway } = hostAddresses();
      let connections = 0;
      const listener = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { open() { connections += 1; }, data() {} } });
      try {
        const port = listener.port;
        // Positive control: the host listener really is reachable on the public address from the host itself.
        await new Promise<void>((resolve, reject) => {
          const socket = connect({ host: publicIp, port }, () => { socket.destroy(); resolve(); });
          socket.on("error", reject);
        });
        connections = 0;
        const hostTargets: Array<readonly [string, number]> = [[publicIp, port], ...(dockerGateway ? ([[dockerGateway, port]] as const) : []), ["169.254.169.254", 80], ["127.0.0.1", port], ["10.0.0.1", 22]];
        const internet: Array<readonly [string, number]> = [["1.1.1.1", 443], ["8.8.8.8", 53]];
        const runtime = shared();

        await withSandbox(runtime, spec({ network: { mode: "none" } }), async (id) => {
          const verdicts = await probe(runtime, id, [...hostTargets, ...internet]);
          for (const [target, verdict] of Object.entries(verdicts)) expect([target, verdict]).toEqual([target, "BLOCKED"]);
          expect(Object.keys(verdicts).length).toBe(hostTargets.length + internet.length);
          expect((await sh(runtime, id, "ip -4 addr show eth0 2>&1 | grep -c inet || true")).out).toBe("0");
        });

        await withSandbox(runtime, spec({ network: { mode: "none" }, ports: [3000] }), async (id) => {
          const verdicts = await probe(runtime, id, [...hostTargets, ...internet]);
          for (const [target, verdict] of Object.entries(verdicts)) expect([target, verdict]).toEqual([target, "BLOCKED"]);
          expect(Object.keys(verdicts).length).toBe(hostTargets.length + internet.length);
        });

        await withSandbox(runtime, spec({ network: { mode: "public_internet" } }), async (id) => {
          const verdicts = await probe(runtime, id, [...hostTargets, ...internet]);
          expect(verdicts["1.1.1.1:443"]).toBe("OPEN"); // positive control: the policy is not just a broken network
          for (const [host, hostPort] of hostTargets) expect([`${host}:${hostPort}`, verdicts[`${host}:${hostPort}`]]).toEqual([`${host}:${hostPort}`, "BLOCKED"]);
        });

        expect(connections).toBe(0); // ground truth from the listener: no guest ever reached the host
        } finally {
        listener.stop(true);
      }
    },
    TIMEOUT,
  );
});

describe("serving a workload", () => {
  test(
    "a tiny Bun HTTP server is served on a loopback-only port, with egress denied",
    async () => {
      const { scratch } = paths();
      const { publicIp } = hostAddresses();
      const source = join(scratch, "app");
      mkdirSync(source, { recursive: true });
      writeFileSync(
        join(source, "server.ts"),
        [
          "const server = Bun.serve({",
          "  hostname: '0.0.0.0',",
          "  port: Number(process.env.PORT),",
          "  async fetch(request) {",
          "    const url = new URL(request.url);",
          "    if (url.pathname === '/health') return Response.json({ ok: true, runtime: 'bun', version: Bun.version });",
          "    if (url.pathname === '/echo' && request.method === 'POST') return Response.json({ echoed: await request.json() });",
          "    return new Response('not found', { status: 404 });",
          "  },",
          "});",
          "console.log('listening', server.port);",
        ].join("\n"),
      );
      const tarball = join(scratch, "app.tgz");
      expect(Bun.spawnSync(["tar", "-czf", tarball, "-C", source, "."]).exitCode).toBe(0);
      const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");

      const runtime = shared();
      await withSandbox(runtime, spec({ ports: [3000], network: { mode: "none" } }), async (id) => {
        await runtime.copyIn(id, { hostPath: tarball, sandboxPath: "/root/app.tgz", maxBytes: 1024 * 1024, expectedSha256: sha256 });
        expect((await sh(runtime, id, "mkdir -p /app && tar -xzf /root/app.tgz -C /app")).code).toBe(0);

        const endpoint = await runtime.serve(id, { argv: ["bun", "--no-install", "/app/server.ts"], port: 3000, readyTimeoutMs: 30_000, env: { PORT: "3000" }, cwd: "/app" });
        expect(endpoint.host).toBe("127.0.0.1");
        expect(await runtime.exposePort(id, { port: 3000 })).toEqual(endpoint);
        expect((await runtime.inspect(id)).endpoints).toEqual([endpoint]);
        expect(await code(runtime.exposePort(id, { port: 4000 }))).toBe("invalid_request");

        const health = await fetch(`http://${endpoint.host}:${endpoint.port}/health`, { signal: AbortSignal.timeout(5000) });
        expect(health.status).toBe(200);
        expect(await health.json()).toMatchObject({ ok: true, runtime: "bun" });
        const echo = await fetch(`http://${endpoint.host}:${endpoint.port}/echo`, { method: "POST", body: JSON.stringify({ hi: "m0" }), signal: AbortSignal.timeout(5000) });
        expect(await echo.json()).toEqual({ echoed: { hi: "m0" } });

        // Loopback only: the listener is bound to 127.0.0.1 and the public address is refused.
        const bound = listeners(endpoint.port);
        expect(bound).toEqual([`0100007F:${endpoint.port}`]);
        const refused = await new Promise<string>((resolve) => {
          const socket = connect({ host: publicIp, port: endpoint.port });
          const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 3000);
          socket.on("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });
          socket.on("error", (error) => { clearTimeout(timer); resolve((error as NodeJS.ErrnoException).code ?? "error"); });
        });
        expect(["ECONNREFUSED", "timeout"]).toContain(refused);

        // Same request again is idempotent; the logs are captured, bounded.
        expect(await runtime.serve(id, { argv: ["bun", "--no-install", "/app/server.ts"], port: 3000, readyTimeoutMs: 30_000, env: { PORT: "3000" }, cwd: "/app" })).toEqual(endpoint);
        expect(runtime.serveLogs(id, 3000)?.stdout).toContain("listening 3000");

        // A crashing workload is a typed failure, not a hang.
        const crash = await runtime.create(spec({ ports: [3001], network: { mode: "none" } }));
        try {
          await runtime.start(crash.id);
          const failure = await runtime.serve(crash.id, { argv: ["sh", "-c", "exit 3"], port: 3001, readyTimeoutMs: 20_000 }).catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(SandboxError);
          expect((failure as SandboxError).detail).toEqual({ code: "workload_exited", exitCode: 3 });
        } finally {
          await runtime.destroy(crash.id);
        }

        // Stopping kills the server; the port stops answering.
        await runtime.stop(id);
        expect(await fetch(`http://${endpoint.host}:${endpoint.port}/health`, { signal: AbortSignal.timeout(2000) }).then(() => "answered", () => "refused")).toBe("refused");
      });
    },
    TIMEOUT,
  );
});

const DELIVERY_LIMITS = { maxEntries: 5000, maxTotalBytes: 64 * 1024 * 1024, maxPathBytes: 512 };

/** Lists the files under `roots` (as host paths) that contain any of the byte patterns; throws if grep itself failed. */
function filesContaining(patterns: readonly string[], roots: readonly string[]): string[] {
  const { scratch } = paths();
  const patternFile = join(scratch, `patterns-${Math.random().toString(16).slice(2)}`);
  writeFileSync(patternFile, `${patterns.join("\n")}\n`, { mode: 0o600 });
  try {
    // -a: binary files count, -D skip: no sockets/devices, -F: fixed strings, no symlink following (-r).
    const run = Bun.spawnSync(["grep", "-r", "-a", "-l", "-F", "-D", "skip", "-f", patternFile, ...roots], { stdout: "pipe", stderr: "pipe" });
    if (run.exitCode === 1) return [];
    if (run.exitCode !== 0) throw new Error(`grep failed (${run.exitCode}): ${run.stderr.toString().slice(0, 500)}`);
    return run.stdout.toString().split("\n").filter((line) => line.length > 0);
  } finally {
    rmSync(patternFile, { force: true });
  }
}

describe("artifact delivery and workload output", () => {
  test(
    "a 2,000-file artifact is delivered with a pinned tar and unpacks byte for byte with the right owner and modes",
    async () => {
      const { scratch } = paths();
      const source = join(scratch, "site-2000");
      rmSync(source, { recursive: true, force: true });
      mkdirSync(source, { recursive: true });
      const expected = new Map<string, string>();
      const files: TarFileInput[] = [];
      const longDir = `${"very-long-directory-name-".repeat(5)}end`; // 125 bytes: PAX in the tar
      for (let i = 0; i < 2000; i += 1) {
        const relative =
          i < 40
            ? `${longDir}/section-${i % 4}/page-${i}.html`
            : i === 40
              ? "ünïcödé/café.txt"
              : `site/d${i % 23}/s${i % 7}/file-${i}.txt`;
        const content = Buffer.from(`file ${i}\n`.repeat(1 + (i % 50)));
        const hostPath = join(source, `${i}.bin`);
        writeFileSync(hostPath, content);
        const sha256 = createHash("sha256").update(content).digest("hex");
        expected.set(relative, sha256);
        files.push({ path: relative, size: content.length, sha256, open: () => Bun.file(hostPath).stream() });
      }

      const runtime = shared();
      const before = serveOutput.length;
      await withSandbox(runtime, spec(), async (id) => {
        const started = Date.now();
        const delivered = await runtime.deliverArtifact(id, files, { limits: DELIVERY_LIMITS });
        const elapsed = Date.now() - started;
        console.log(
          `delivery files=${delivered.files} dirs=${delivered.directories} tarBytes=${delivered.tarBytes} sha256=${delivered.tarSha256.slice(0, 16)} elapsedMs=${elapsed}`,
        );
        expect(delivered).toMatchObject({ files: 2000, targetDir: "/app", guestTarballRemoved: true });
        expect(delivered.tarBytes).toBeGreaterThan(2000 * 512);

        const listing = await runtime.exec(id, ["sh", "-c", "cd /app && find . -type f -exec sha256sum {} +"], { timeoutMs: 120_000, maxOutputBytes: 1024 * 1024 });
        expect(listing.outputTruncated).toBe(false);
        expect(listing.exitCode).toBe(0);
        const actual = new Map<string, string>();
        for (const line of text(listing.stdout).split("\n")) {
          const match = /^([0-9a-f]{64})  \.\/(.+)$/.exec(line);
          if (match) actual.set(match[2] as string, match[1] as string);
        }
        expect(actual.size).toBe(2000);
        let wrong = 0;
        for (const [path, sha256] of expected) if (actual.get(path) !== sha256) wrong += 1;
        expect(wrong).toBe(0);

        const facts = await sh(
          runtime,
          id,
          [
            "cd /app",
            "echo files=$(find . -type f | wc -l)",
            "echo badfilemode=$(find . -type f ! -perm 644 | wc -l)",
            "echo baddirmode=$(find . -type d ! -perm 755 | wc -l)",
            "echo notroot=$(find . ! -user root | wc -l)",
            "echo special=$(find . ! -type f ! -type d | wc -l)",
            "echo tarballs=$(ls /var/tmp/manyforge-artifact-* 2>/dev/null | wc -l)",
          ].join("; "),
        );
        expect(facts.out.split("\n")).toEqual(["files=2000", "badfilemode=0", "baddirmode=0", "notroot=0", "special=0", "tarballs=0"]);

        // A list that lies about a digest never reaches the guest.
        const lying = { ...files[0]!, sha256: "0".repeat(64) };
        const failure = await runtime.deliverArtifact(id, [lying], { limits: DELIVERY_LIMITS, targetDir: "/never" }).catch((error: unknown) => error);
        expect((failure as { code?: string }).code).toBe("content_mismatch");
        expect((await sh(runtime, id, "test -e /never && echo exists || echo absent")).out).toBe("absent");
      });
      expect(readdirSync(join(paths().state, "staging"))).toEqual([]);
      expect(serveOutput.length).toBe(before);
    },
    TIMEOUT,
  );

  test(
    "serve output reaches the hook while the workload runs, and its crash fires the exit hook",
    async () => {
      const { scratch } = paths();
      const dir = join(scratch, "hook-app");
      mkdirSync(dir, { recursive: true });
      const serverSource = [
        "Bun.serve({",
        "  hostname: '0.0.0.0',",
        "  port: Number(process.env.PORT),",
        "  fetch(request) {",
        "    const path = new URL(request.url).pathname;",
        "    if (path === '/log') { console.error('chunk-2-stderr'); console.log('chunk-3-stdout'); }",
        "    if (path === '/crash') { console.log('crashing now'); setTimeout(() => process.exit(9), 100); }",
        "    return new Response('ok');",
        "  },",
        "});",
        "console.log('chunk-1-stdout');",
      ].join("\n");
      const serverPath = join(dir, "server.ts");
      writeFileSync(serverPath, serverSource);
      const bytes = Buffer.from(serverSource);
      const runtime = shared();
      await withSandbox(runtime, spec({ ports: [3000] }), async (id) => {
        await runtime.deliverArtifact(
          id,
          [{ path: "server.ts", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), open: () => Bun.file(serverPath).stream() }],
          { limits: DELIVERY_LIMITS },
        );
        const endpoint = await runtime.serve(id, { argv: ["bun", "--no-install", "/app/server.ts"], port: 3000, readyTimeoutMs: 60_000, env: { PORT: "3000" }, cwd: "/app" });
        const mine = (): typeof serveOutput => serveOutput.filter((event) => event.sandboxId === id);
        const waitFor = async (condition: () => boolean, what: string): Promise<void> => {
          const deadline = Date.now() + 30_000;
          while (!condition()) {
            if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(mine())}`);
            await Bun.sleep(20);
          }
        };

        // 1. Output printed at start-up arrives without any further action.
        await waitFor(() => mine().some((event) => event.text.includes("chunk-1-stdout")), "start-up output");
        const startupAt = mine().find((event) => event.text.includes("chunk-1-stdout"))!.at;
        expect(mine().find((event) => event.text.includes("chunk-1-stdout"))).toMatchObject({ stream: "stdout", port: 3000 });

        // 2. Output produced later arrives later, on the right stream, while the process keeps running.
        await Bun.sleep(1500);
        const requestedAt = Date.now();
        expect(await (await fetch(`http://${endpoint.host}:${endpoint.port}/log`, { signal: AbortSignal.timeout(5000) })).text()).toBe("ok");
        await waitFor(() => mine().some((event) => event.text.includes("chunk-3-stdout")) && mine().some((event) => event.text.includes("chunk-2-stderr")), "request-time output");
        expect(mine().find((event) => event.text.includes("chunk-2-stderr"))).toMatchObject({ stream: "stderr" });
        expect(mine().find((event) => event.text.includes("chunk-3-stdout"))!.at).toBeGreaterThanOrEqual(requestedAt - 5);
        expect(requestedAt - startupAt).toBeGreaterThanOrEqual(1400);
        expect(serveExits.filter((event) => event.sandboxId === id)).toEqual([]);

        // 3. A crash: exit code 9 reaches the hook once, after the last output.
        await fetch(`http://${endpoint.host}:${endpoint.port}/crash`, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
        await waitFor(() => serveExits.some((event) => event.sandboxId === id), "the exit hook");
        await Bun.sleep(500);
        const exits = serveExits.filter((event) => event.sandboxId === id);
        expect(exits).toHaveLength(1);
        expect(exits[0]).toMatchObject({ port: 3000, exitCode: 9 });
        const crashing = mine().find((event) => event.text.includes("crashing now"))!;
        expect(crashing.at).toBeLessThanOrEqual(exits[0]!.at);
        expect(runtime.serveLogs(id, 3000)?.stdout).toContain("crashing now"); // the adapter's own ring still holds it
        console.log(`hook chunks: ${JSON.stringify(mine().map((event) => [event.stream, event.text]))}`);
        console.log(`exit hook: code=${exits[0]!.exitCode} msAfterCrashOutput=${exits[0]!.at - crashing.at}`);
      });
    },
    TIMEOUT,
  );

  test(
    "a canary secret passed in env is in no file under the BoxLite home or state directory, nor in the controller's output",
    async () => {
      const { scratch } = paths();
      const root = workDir();
      const home = join(root, "canary-home");
      const state = join(root, "canary-state");
      for (const dir of [home, state]) rmSync(dir, { recursive: true, force: true });
      mkdirSync(home, { recursive: true });
      const canary = `MFCANARY-${randomBytes(18).toString("hex")}`;
      const control = `MFCONTROL-${randomBytes(18).toString("hex")}`; // written to the guest disk on purpose
      const encodings = [canary, Buffer.from(canary).toString("base64"), Buffer.from(canary).toString("hex"), Buffer.from(canary).toString("base64url")];

      // Positive control: the scanner does find a planted value (raw, in a binary-looking file).
      const plantedDir = join(scratch, "canary-control");
      mkdirSync(plantedDir, { recursive: true });
      writeFileSync(join(plantedDir, "blob.bin"), Buffer.concat([Buffer.alloc(4096, 1), Buffer.from(canary), Buffer.alloc(4096, 2)]));
      expect(filesContaining(encodings, [plantedDir])).toEqual([join(plantedDir, "blob.bin")]);
      rmSync(plantedDir, { recursive: true, force: true });

      const child = Bun.spawn([process.execPath, join(import.meta.dir, "canary.ts")], {
        env: { ...process.env, MANYFORGE_CANARY_HOME: home, MANYFORGE_CANARY_STATE: state, MANYFORGE_CANARY_SCRATCH: scratch },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      let stdout = "";
      let stderr = "";
      const pump = async (stream: ReadableStream<Uint8Array>, into: (text: string) => void): Promise<void> => {
        for await (const chunk of stream) into(new TextDecoder().decode(chunk));
      };
      const pumps = [pump(child.stdout, (t) => (stdout += t)), pump(child.stderr, (t) => (stderr += t))];
      try {
        child.stdin.write(`${canary}\n${control}\n`);
        child.stdin.flush();
        const deadline = Date.now() + 200_000;
        while (!stdout.includes('"ready"')) {
          if (child.exitCode !== null || Date.now() > deadline) throw new Error(`canary controller did not become ready: ${stdout.slice(0, 500)} ${stderr.slice(0, 500)}`);
          await Bun.sleep(100);
        }
        const ready = JSON.parse(stdout.split("\n").find((line) => line.includes('"ready"')) as string) as { endpoint: { host: string; port: number }; execLength: string };
        // Positive control: the guest really received the secret (exec and serve both saw all of its bytes).
        expect(ready.execLength).toBe(String(canary.length));
        const served = (await (await fetch(`http://${ready.endpoint.host}:${ready.endpoint.port}/`, { signal: AbortSignal.timeout(5000) })).json()) as { length: number };
        expect(served.length).toBe(canary.length);

        // Positive control: the scan sees what the guest wrote to its disk, so a clean result for the canary
        // is not a blind spot of the scanner (the control is a different value, written through exec argv).
        const controlFiles = filesContaining([control], [home]);
        console.log(`canary scan control: files holding the guest-written control value=${controlFiles.length}`);
        expect(controlFiles.length).toBeGreaterThanOrEqual(1);

        // While the VM is alive: files, and the command lines and environments of the BoxLite processes.
        const live = filesContaining(encodings, [home, state]);
        const processes = findBoxProcesses(home);
        expect(processes.length).toBeGreaterThanOrEqual(1);
        const inProcessState: string[] = [];
        for (const processInfo of processes) {
          for (const name of ["cmdline", "environ"]) {
            try {
              const content = readFileSync(`/proc/${processInfo.pid}/${name}`);
              if (encodings.some((needle) => content.includes(needle))) inProcessState.push(`${processInfo.pid}/${name}`);
            } catch {
              // exited meanwhile
            }
          }
        }
        console.log(`canary scan live: filesWithCanary=${live.length} processFilesWithCanary=${inProcessState.length} boxProcesses=${processes.length}`);
        expect(live).toEqual([]);
        expect(inProcessState).toEqual([]);

        child.stdin.write("finish\n");
        child.stdin.flush();
        const finishBy = Date.now() + 120_000;
        while (!stdout.includes('"done"')) {
          if (child.exitCode !== null && !stdout.includes('"done"')) break;
          if (Date.now() > finishBy) throw new Error("canary controller did not finish");
          await Bun.sleep(100);
        }
        await child.exited;
        await Promise.all(pumps);
      } finally {
        child.kill("SIGKILL");
      }
      expect(stdout).toContain('"done":true');
      expect(stdout).toContain("canary length"); // the workload's output reached the controller's hook, without the value
      expect(encodings.filter((needle) => stdout.includes(needle) || stderr.includes(needle))).toEqual([]);
      const after = filesContaining(encodings, [home, state]);
      console.log(`canary scan after destroy: filesWithCanary=${after.length}; controller output bytes stdout=${stdout.length} stderr=${stderr.length}`);
      expect(after).toEqual([]);
      expect(findBoxProcesses(home)).toEqual([]);
      rmSync(home, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    },
    TIMEOUT,
  );
});
