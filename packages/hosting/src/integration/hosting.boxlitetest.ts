/**
 * Opt-in KVM suite of the hosting supervisor (#14 block 4): real BoxLite microVMs, the real supervisor, SQLite, the
 * filesystem artifact store and real HTTP. Nothing is mocked. Run it with `bun run test:hosting` on a Linux host with
 * a usable /dev/kvm, after `bun packages/hosting/fixtures/build.ts`:
 *
 *   MANYFORGE_HOSTING_KVM_DIR=<absolute work dir> HOME=<work>/home XDG_DATA_HOME=<work>/home/.local/share bun run test:hosting
 *
 * It never uses more than two VMs of 256 MiB (the adapter's limits enforce it) and writes only below its work dir.
 * Measurements go to stdout as `RESULT {...}` lines and to `<work>/results.jsonl`.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const here = dirname(fileURLToPath(import.meta.url));
const work = process.env.MANYFORGE_HOSTING_KVM_DIR ?? "";
if (!work.startsWith("/")) throw new Error("set MANYFORGE_HOSTING_KVM_DIR to an absolute, disposable work directory");
const fixtures = join(here, "..", "..", "fixtures", "out");
for (const name of ["elysia-v1", "elysia-v2", "elysia-bad", "astro-bundled", "astro-closure"]) {
  if (!existsSync(join(fixtures, name))) throw new Error(`fixture ${name} is missing: run bun packages/hosting/fixtures/build.ts`);
}
const resultsFile = join(work, "results.jsonl");
const record = (name: string, data: Record<string, unknown>) => {
  const line = JSON.stringify({ name, at: new Date().toISOString(), ...data });
  console.log(`RESULT ${line}`);
  appendFileSync(resultsFile, `${line}\n`);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs: number, stepMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

class Controller {
  readonly events: Array<Record<string, unknown>> = [];
  readonly stderr: string[] = [];
  readonly #pending = new Map<number, (message: { ok: boolean; result?: unknown; error?: string; ms: number }) => void>();
  #seq = 0;
  proxyPort = 0;
  readonly startedAt = Date.now();
  readonly proc: ReturnType<typeof Bun.spawn>;

  private constructor(proc: ReturnType<typeof Bun.spawn>) {
    this.proc = proc;
  }

  static async start(label: string): Promise<Controller> {
    const proc = Bun.spawn(["bun", join(here, "controller.ts"), work], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: join(work, "home"), XDG_DATA_HOME: join(work, "home", ".local", "share") },
    });
    const controller = new Controller(proc);
    void controller.#pump(proc.stdout as ReadableStream<Uint8Array>);
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) controller.stderr.push(decoder.decode(chunk));
    })();
    const ready = await until(`${label} controller ready`, () => controller.events.find((e) => e.event === "ready"), 180_000, 100);
    controller.proxyPort = ready.proxyPort as number;
    return controller;
  }

  async #pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          this.events.push({ event: "raw", line });
          continue;
        }
        if (typeof message.id === "number") this.#pending.get(message.id)?.(message as never);
        else this.events.push(message);
      }
    }
  }

  call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 240_000): Promise<T> {
    const id = ++this.#seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${cmd} timed out after ${timeoutMs} ms`)), timeoutMs);
      this.#pending.set(id, (message) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (message.ok) resolve(message.result as T);
        else reject(new Error(`${cmd} failed: ${message.error}`));
      });
      (this.proc.stdin as { write(data: string): void }).write(`${JSON.stringify({ id, cmd, ...args })}\n`);
    });
  }

  get(path: string, timeoutMs = 10_000) {
    return fetch(`http://127.0.0.1:${this.proxyPort}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  }

  async kill9(): Promise<void> {
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }

  async shutdown(): Promise<void> {
    try {
      await this.call("shutdown", {}, 60_000);
    } catch {
      // already gone
    }
    await Promise.race([this.proc.exited, sleep(10_000)]);
    if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
  }
}

/** Sequential GETs against the proxy until stopped; records every status, digest and latency. */
function loop(controller: Controller, path: string, intervalMs = 25) {
  const seen: Array<{ at: number; status: number; digest: string | null; ms: number; error?: string }> = [];
  let stop = false;
  const done = (async () => {
    while (!stop) {
      const started = performance.now();
      try {
        const response = await controller.get(path);
        await response.arrayBuffer();
        seen.push({ at: Date.now(), status: response.status, digest: response.headers.get("x-live-digest"), ms: performance.now() - started });
      } catch (error) {
        seen.push({ at: Date.now(), status: 0, digest: null, ms: performance.now() - started, error: error instanceof Error ? error.name : "error" });
      }
      await sleep(intervalMs);
    }
  })();
  return {
    seen,
    async stop() {
      stop = true;
      await done;
      return seen;
    },
  };
}

const summarize = (seen: Array<{ status: number; digest: string | null; ms: number }>) => {
  const lat = seen.map((s) => s.ms).sort((a, b) => a - b);
  const digests: string[] = [];
  for (const s of seen) if (s.digest !== null && digests.at(-1) !== s.digest) digests.push(s.digest);
  return {
    requests: seen.length,
    failed: seen.filter((s) => s.status !== 200).length,
    statuses: Object.fromEntries([...new Set(seen.map((s) => s.status))].map((c) => [c, seen.filter((s) => s.status === c).length])),
    p50Ms: Math.round(lat[Math.floor(lat.length * 0.5)] ?? 0),
    p95Ms: Math.round(lat[Math.floor(lat.length * 0.95)] ?? 0),
    maxMs: Math.round(lat.at(-1) ?? 0),
    digestSequence: digests.map((d) => d.slice(0, 8)),
  };
};

let controller: Controller | undefined;
beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, "home", ".local", "share"), { recursive: true });
  await mkdir(join(work, "tmp"), { recursive: true });
});
afterAll(async () => {
  await controller?.shutdown();
});

describe("Elysia bundle on Bun in a BoxLite microVM", () => {
  let project = "";
  const digests = { v1: "", v2: "", bad: "" } as Record<"v1" | "v2" | "bad", string>;
  let previewId = "";

  test("upload, preview ready (cold), response and env delivered, output redacted", async () => {
    controller = await Controller.start("first");
    const c = controller;
    record("controller-first-start", { ms: Date.now() - c.startedAt, reconcile: c.events.find((e) => e.event === "reconciled") });
    project = (await c.call("project")).id;
    for (const name of ["v1", "v2", "bad"] as const) {
      const uploaded = await c.call("upload", { projectId: project, dir: join(fixtures, `elysia-${name}`) });
      digests[name] = uploaded.digest;
      record("upload", { name: `elysia-${name}`, ...uploaded });
    }
    await c.call("envSet", { projectId: project, scopes: ["preview"], set: { FIXTURE_GREETING: "hello-preview", FIXTURE_SECRET: "preview-test-secret-9f3a" } });
    await c.call("envSet", { projectId: project, scopes: ["production"], set: { FIXTURE_GREETING: "hello-production", FIXTURE_SECRET: "production-secret-77c1" } });

    // v2 and the bad digest are "previewed" (approved) without starting anything: that is what makes a digest publishable
    await c.call("approve", { projectId: project, digest: digests.v2 });
    await c.call("approve", { projectId: project, digest: digests.bad });
    const approved = await c.call("approve", { projectId: project, digest: digests.v1 });
    previewId = approved.previewId;
    const started = Date.now();
    const outcome = await c.call("previewCreated", { previewId, projectId: project, digest: digests.v1, expiresAt: approved.expiresAt });
    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    await until("preview ready", async () => ((await c.call("route", { target: { kind: "preview", previewId } })).ok ? true : undefined), 180_000, 250);
    const coldMs = Date.now() - started;
    const response = await c.get(`/preview/${previewId}/`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { marker: string; env: string; runtime: string };
    expect(body).toMatchObject({ marker: "v1", env: "hello-preview", runtime: "bun 1.4.5" }); // the PREVIEW scope, not production
    const stats = await c.call("stats");
    record("preview-ready-cold", { coldMs, vmRssMiB: stats.vmRssMiB, memAvailableMiB: stats.memAvailableMiB, body });

    await c.get(`/preview/${previewId}/__log`);
    await sleep(500);
    const logs = await c.call("logs", { target: { kind: "preview", previewId } });
    const text = JSON.stringify(logs);
    expect(text).toContain("secret-in-log: [REDACTED:FIXTURE_SECRET]");
    expect(text).not.toContain("preview-test-secret-9f3a");
    record("log-redaction", { source: logs.source, lines: logs.lines.length });
  });

  test("publish v1 (a candidate beside the preview), then delete the preview", async () => {
    const c = controller!;
    const t = Date.now();
    const outcome = await c.call("publish", { projectId: project, digest: digests.v1, expectedCurrentDigest: null });
    expect(outcome).toMatchObject({ ok: true, changed: true });
    record("first-publish", { ms: Date.now() - t });
    const prod = await (await c.get(`/site/${project}/`)).json();
    expect(prod).toMatchObject({ marker: "v1", env: "hello-production" });
    await c.call("deletePreview", { previewId });
    expect((await c.call("status")).capacity.used).toBe(1);
  });

  test("publish v2 under load: 0 failed GETs across the switch, old instance drained and destroyed", async () => {
    const c = controller!;
    const l = loop(c, `/site/${project}/`);
    await sleep(1500);
    const before = await c.call("instances", { projectId: project });
    const t = Date.now();
    const outcome = await c.call("publish", { projectId: project, digest: digests.v2, expectedCurrentDigest: digests.v1 });
    const rolloutMs = Date.now() - t;
    expect(outcome).toMatchObject({ ok: true, changed: true });
    await sleep(2000);
    const seen = await l.stop();
    const summary = summarize(seen);
    record("switch-under-load-v1-to-v2", { rolloutMs, ...summary });
    expect(summary.failed).toBe(0);
    expect(summary.requests).toBeGreaterThan(40);
    expect(summary.digestSequence).toEqual([digests.v1.slice(0, 8), digests.v2.slice(0, 8)]);
    const after = await c.call("instances", { projectId: project });
    expect(after.filter((i: { status: string }) => i.status === "ready")).toHaveLength(1);
    expect(before.length).toBeLessThan(after.length);
    expect((await c.call("status")).capacity.used).toBe(1);
  });

  test("crash, then restart in the same VM with backoff", async () => {
    const c = controller!;
    const l = loop(c, `/site/${project}/`, 100);
    await sleep(500);
    const t = Date.now();
    await c.get(`/site/${project}/__crash`).catch(() => undefined);
    await until("instance restarting", async () => ((await c.get(`/site/${project}/`)).status === 503 ? true : undefined), 15_000, 50).catch(() => undefined);
    await until("served again", async () => ((await c.get(`/site/${project}/`)).status === 200 ? true : undefined), 90_000, 100);
    const downMs = Date.now() - t;
    await sleep(500);
    const summary = summarize(await l.stop());
    const instance = (await c.call("instances", { projectId: project })).find((i: { status: string }) => i.status === "ready");
    const events = (await c.call("instanceEvents", { instanceId: instance.id })).map((e: { event: string; detail: string | null }) => `${e.event}${e.detail ? `:${e.detail}` : ""}`);
    record("crash-and-restart", { downMs, ...summary, events });
    expect(events).toEqual(expect.arrayContaining(["exited:9", "restarting:1", "ready"]));
    expect((await c.call("status")).capacity.used).toBe(1); // the same VM
  });

  test("health-gated rollback to v1 under load: 0 failed GETs", async () => {
    const c = controller!;
    const l = loop(c, `/site/${project}/`);
    await sleep(1000);
    const t = Date.now();
    const outcome = await c.call("rollback", { projectId: project, toDigest: digests.v1, expectedCurrentDigest: digests.v2 });
    const rolloutMs = Date.now() - t;
    expect(outcome).toMatchObject({ ok: true, changed: true });
    await sleep(1500);
    const summary = summarize(await l.stop());
    record("rollback-under-load", { rolloutMs, ...summary });
    expect(summary.failed).toBe(0);
    expect(summary.digestSequence.at(-1)).toBe(digests.v1.slice(0, 8));
  });

  test("a bad candidate (failing health) never takes over: the old release keeps serving with 0 failed GETs", async () => {
    const c = controller!;
    const l = loop(c, `/site/${project}/`);
    await sleep(1000);
    const t = Date.now();
    const outcome = await c.call("publish", { projectId: project, digest: digests.bad, expectedCurrentDigest: digests.v1 });
    const rolloutMs = Date.now() - t;
    expect(outcome).toMatchObject({ ok: false, reason: "health_gate_failed" });
    await sleep(1000);
    const summary = summarize(await l.stop());
    // Where the time goes: the failed candidate's own timeline (events and its persisted, redacted log)
    const failed = (await c.call("instances", { projectId: project })).find((i: { status: string; failureReason: string | null }) => i.status === "failed");
    const timeline = failed === undefined ? null : {
      events: (await c.call("instanceEvents", { instanceId: failed.id })).map((e: { event: string; detail: string | null; at: number }) => `${e.event}${e.detail ? `:${e.detail}` : ""}@${e.at - failed.createdAt}ms`),
      log: ((await c.call("persistedLog", { instanceId: failed.id })) as string | null)?.split("\n").filter(Boolean).map((line) => line.slice(11, 24) + line.slice(24)),
    };
    record("bad-candidate", { rolloutMs, ...summary });
    record("bad-candidate-timeline", { timeline });
    expect(summary.failed).toBe(0);
    expect(summary.digestSequence).toEqual([digests.v1.slice(0, 8)]);
    expect(await c.call("pointer", { projectId: project })).toMatchObject({ digest: digests.v1 });
    expect((await c.call("status")).capacity.used).toBe(1); // the candidate's VM is gone
  });

  test("SIGKILL of the controller: a new controller reconciles and serves the same release again", async () => {
    const c = controller!;
    const before = await c.call("status");
    const killedAt = Date.now();
    await c.kill9();
    // the VM must be gone with the controller (jailer off: its shim dies with its parent)
    await sleep(2500);
    const second = await Controller.start("second");
    controller = second;
    const reconcile = second.events.find((e) => e.event === "reconciled") as { ms: number; report: Record<string, unknown> };
    const served = await until("served after restart", async () => {
      const r = await second.get(`/site/${project}/`).catch(() => undefined);
      return r?.status === 200 ? r : undefined;
    }, 120_000, 100);
    const servedAfterMs = Date.now() - killedAt;
    const body = (await served.json()) as { marker: string };
    record("sigkill-recovery", { servedAfterKillMs: servedAfterMs, controllerStartToReadyMs: Date.now() - second.startedAt, reconcileMs: reconcile.ms, report: reconcile.report, instancesBefore: before.instances.length });
    expect(body.marker).toBe("v1");
    expect(reconcile.report).toMatchObject({ productionRecreated: [project], productionFailed: [] });
    expect(servedAfterMs).toBeLessThan(120_000);
    const instances = await second.call("instances", { projectId: project });
    expect(instances.filter((i: { status: string }) => i.status === "lost").length).toBeGreaterThan(0);
    expect(instances.filter((i: { status: string }) => i.status === "ready")).toHaveLength(1);
  });
});

describe("Astro SSR on Bun", () => {
  let bundled = { project: "", digest: "" };

  test("recipe vite.ssr.noExternal (dependencies bundled): preview ready and rendered", async () => {
    const c = controller!;
    const project = (await c.call("project")).id;
    const uploaded = await c.call("upload", { projectId: project, dir: join(fixtures, "astro-bundled") });
    bundled = { project, digest: uploaded.digest };
    record("astro-bundled-upload", uploaded);
    const approved = await c.call("approve", { projectId: project, digest: uploaded.digest });
    // the Elysia production of the first project holds one VM: this preview is the second
    const started = Date.now();
    await c.call("previewCreated", { previewId: approved.previewId, projectId: project, digest: uploaded.digest, expiresAt: approved.expiresAt });
    await until("astro preview ready", async () => ((await c.call("route", { target: { kind: "preview", previewId: approved.previewId } })).ok ? true : undefined), 180_000, 250);
    const readyMs = Date.now() - started;
    const html = await (await c.get(`/preview/${approved.previewId}/`)).text();
    expect(html).toContain("astro-bundled");
    expect(html).toContain("bun 1.4.5");
    expect((await c.get(`/preview/${approved.previewId}/healthz`)).status).toBe(200);
    const stats = await c.call("stats");
    record("astro-bundled-preview", { readyMs, vmRssMiB: stats.vmRssMiB, memAvailableMiB: stats.memAvailableMiB, files: uploaded.files, bytes: uploaded.bytes });
    await c.call("deletePreview", { previewId: approved.previewId });
  });

  test("recipe pruned dependency closure: does not fit the admission limits; run anyway (raised limits) for comparison", async () => {
    const c = controller!;
    const project = (await c.call("project")).id;
    // 1. under the production admission limits (5,000 entries, 256 MiB, 64 MiB per file, 512-byte paths)
    const refused = await c.call("upload", { projectId: project, dir: join(fixtures, "astro-closure") }).then(
      (r) => ({ accepted: true as const, ...r }),
      (e: Error) => ({ accepted: false as const, error: e.message.slice(0, 160) }),
    );
    record("astro-closure-under-admission-limits", refused);
    expect(refused.accepted).toBe(false);
    // 2. with the persisted-format ceiling (10,000 entries), just to see whether it would run
    const uploaded = await c.call("upload", { projectId: project, dir: join(fixtures, "astro-closure"), limits: { maxEntries: 10_000, maxTotalBytes: 192 * 1024 * 1024, maxFileBytes: 64 * 1024 * 1024, maxPathBytes: 512 } });
    record("astro-closure-upload-raised-limits", uploaded);
    const approved = await c.call("approve", { projectId: project, digest: uploaded.digest });
    const started = Date.now();
    await c.call("previewCreated", { previewId: approved.previewId, projectId: project, digest: uploaded.digest, expiresAt: approved.expiresAt });
    await until("astro closure preview ready", async () => ((await c.call("route", { target: { kind: "preview", previewId: approved.previewId } })).ok ? true : undefined), 240_000, 250);
    const readyMs = Date.now() - started;
    const html = await (await c.get(`/preview/${approved.previewId}/`)).text();
    expect(html).toContain("astro-closure");
    const stats = await c.call("stats");
    record("astro-closure-preview", { readyMs, vmRssMiB: stats.vmRssMiB, files: uploaded.files, bytes: uploaded.bytes });
    await c.call("deletePreview", { previewId: approved.previewId });
  });

  test("the bundled Astro app is published and rendered as production", async () => {
    const c = controller!;
    await c.call("approve", { projectId: bundled.project, digest: bundled.digest }); // deleting the preview withdrew the first approval
    const t = Date.now();
    const published = await c.call("publish", { projectId: bundled.project, digest: bundled.digest, expectedCurrentDigest: null });
    expect(published).toMatchObject({ ok: true });
    const html = await (await c.get(`/site/${bundled.project}/`)).text();
    expect(html).toContain("astro-bundled");
    record("astro-bundled-publish", { ms: Date.now() - t });
  });
});
