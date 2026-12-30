/**
 * Opt-in KVM suite of the hosting supervisor (#14 block 4): real BoxLite microVMs, the real supervisor, SQLite, the
 * filesystem artifact store and real HTTP. Nothing is mocked. Run it with `bun run test:hosting` on a Linux host with
 * a usable /dev/kvm, after `bun packages/hosting/fixtures/build.ts && bun packages/hosting/fixtures/build-binaries.ts`
 * (the second needs Docker):
 *
 *   MANYFORGE_HOSTING_KVM_DIR=<absolute work dir> HOME=<work>/home XDG_DATA_HOME=<work>/home/.local/share bun run test:hosting
 *
 * It never uses more than two VMs of 256 MiB (the adapter's limits enforce it) and writes only below its work dir.
 * Measurements go to stdout as `RESULT {...}` lines and to `<work>/results.jsonl`.
 */
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Controller, here, record, sleep, until, work } from "./support";

const fixtures = join(here, "..", "..", "fixtures", "out");
for (const name of ["elysia-v1", "elysia-v2", "elysia-bad", "astro-bundled", "astro-closure"]) {
  if (!existsSync(join(fixtures, name))) throw new Error(`fixture ${name} is missing: run bun packages/hosting/fixtures/build.ts`);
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

describe("compiled binaries on linux-x64-v1 (kind `binary`)", () => {
  const DATABASE_URL = "postgres://app:kvm-test-only@10.0.0.9:5432/app";
  /** These fixtures need Docker to build, so only the tests here require them: each fails by name when one is absent. */
  const requireFixtures = (...names: string[]) => {
    const missing = names.filter((name) => !existsSync(join(fixtures, name)));
    if (missing.length > 0) throw new Error(`fixtures ${missing.join(", ")} are missing: run bun packages/hosting/fixtures/build-binaries.ts`);
  };
  const guestMemory = 'awk \'/MemTotal|MemAvailable/\' /proc/meminfo; for p in /proc/[0-9]*; do [ "$(readlink $p/exe)" = /app/server ] && grep -E "^(VmRSS|VmHWM|RssAnon|RssFile)" $p/status; done; true';

  // The suites above leave one VM per published project, which is all the adapter allows: their projects are retired first.
  beforeAll(async () => {
    controller ??= await Controller.start("binaries");
    const status = await controller.call("status");
    for (const id of new Set(status.instances.map((i: { projectId: string }) => i.projectId))) await controller.call("retireProject", { projectId: id });
  });

  async function newProject(lang: string) {
    const c = controller!;
    const project = (await c.call("project")).id;
    await c.call("envSet", { projectId: project, scopes: ["preview"], set: { FIXTURE_GREETING: "hello-preview", DATABASE_URL } });
    await c.call("envSet", { projectId: project, scopes: ["production"], set: { FIXTURE_GREETING: "hello-production", DATABASE_URL } });
    const upload = async (name: string) => {
      const uploaded = await c.call("upload", { projectId: project, dir: join(fixtures, name) });
      record("binary-upload", { name, lang, ...uploaded });
      return uploaded.digest as string;
    };
    return { project, upload };
  }

  const served = async (path: string) => {
    const response = await controller!.get(path);
    expect(response.status).toBe(200);
    return response.json();
  };

  test.each(["bun", "go", "rust"])("%s: preview, health, env, publish, rollback, delete", async (lang) => {
    const c = controller!;
    requireFixtures(`binary-${lang}`, `binary-${lang}-v2`);
    const { project, upload } = await newProject(lang);
    const v1 = await upload(`binary-${lang}`);
    const v2 = await upload(`binary-${lang}-v2`);

    const approved = await c.call("approve", { projectId: project, digest: v1 });
    const started = Date.now();
    await c.call("previewCreated", { previewId: approved.previewId, projectId: project, digest: v1, expiresAt: approved.expiresAt });
    const target = { kind: "preview", previewId: approved.previewId };
    await until(`${lang} preview ready`, async () => ((await c.call("route", { target })).ok ? true : undefined), 180_000, 250);
    record("binary-preview-ready", { lang, readyMs: Date.now() - started });
    expect((await c.get(`/preview/${approved.previewId}/health`)).status).toBe(200);
    expect(await served(`/preview/${approved.previewId}/`)).toEqual({ marker: "v1", lang, env: "hello-preview", database: DATABASE_URL });
    const memory = await c.call("guestExec", { target, script: guestMemory });
    expect(memory.out).toContain("VmRSS");
    record("binary-guest-memory", { lang, memory: memory.out, hostVmRssMiB: (await c.call("stats")).vmRssMiB });

    expect(await c.call("publish", { projectId: project, digest: v1, expectedCurrentDigest: null })).toMatchObject({ ok: true });
    expect(await served(`/site/${project}/`)).toMatchObject({ marker: "v1", env: "hello-production", database: DATABASE_URL });
    await c.call("deletePreview", { previewId: approved.previewId });

    await c.call("approve", { projectId: project, digest: v2 });
    expect(await c.call("publish", { projectId: project, digest: v2, expectedCurrentDigest: v1 })).toMatchObject({ ok: true, changed: true });
    expect(await served(`/site/${project}/`)).toMatchObject({ marker: "v2" });
    expect(await c.call("rollback", { projectId: project, toDigest: v1, expectedCurrentDigest: v2 })).toMatchObject({ ok: true, changed: true });
    expect(await served(`/site/${project}/`)).toMatchObject({ marker: "v1" });

    expect(await c.call("retireProject", { projectId: project })).toBe(true);
    expect((await c.get(`/site/${project}/`)).status).toBe(503);
    expect((await c.call("status")).capacity.used).toBe(0);
  });

  test.each([
    ["misses a shared library", "binary-broken", "libfixture.so"],
    // The unverified case: what BoxLite does with a missing ELF interpreter. The log is recorded for the evidence.
    ["is built for musl", "binary-musl", "build it statically or against glibc"],
  ])("a binary that %s keeps the old release serving and says so in its log", async (_name, fixture, expected) => {
    const c = controller!;
    requireFixtures("binary-go", fixture);
    const { project, upload } = await newProject(fixture);
    const good = await upload("binary-go");
    const broken = await upload(fixture);
    await c.call("approve", { projectId: project, digest: good });
    expect(await c.call("publish", { projectId: project, digest: good, expectedCurrentDigest: null })).toMatchObject({ ok: true });
    await c.call("approve", { projectId: project, digest: broken });
    expect(await c.call("publish", { projectId: project, digest: broken, expectedCurrentDigest: good })).toMatchObject({ ok: false });
    expect(await c.call("pointer", { projectId: project })).toMatchObject({ digest: good });
    expect(await served(`/site/${project}/`)).toMatchObject({ marker: "v1", lang: "go" });
    const failed = (await c.call("instances", { projectId: project })).find((i: { status: string }) => i.status === "failed");
    const log = await c.call("persistedLog", { instanceId: failed.id });
    record("binary-failed-start", { fixture, log, events: await c.call("instanceEvents", { instanceId: failed.id }) });
    expect(log).toContain(expected);
    expect((await c.call("status")).capacity.used).toBe(1);
    await c.call("retireProject", { projectId: project });
  });
});
