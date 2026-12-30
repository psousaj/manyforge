/**
 * Kind `binary` (ADR 0012 amendment) through the supervisor with the fake runtime: the program is started directly,
 * only it is delivered executable, and everything downstream (gate, restart, rollout, rollback) is the same path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNTIME_CATALOG } from "@manyforge/artifacts";
import { liveProduction, published, route, settle, startPreview } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness;
afterEach(() => h.cleanup());

const BINARY = { kind: "binary", health: { path: "/health", timeoutSeconds: 5 } } as const;
const pointer = (projectId: string) => h.releases.current(projectId)?.digest;
const logsOfPreview = async (previewId: string) => (await h.supervisor.logs({ kind: "preview", previewId })).lines.map((line) => line.text).join("\n");

describe("a binary app", () => {
  test("is executed directly from the linux-x64-v1 image, with the platform environment and only its entry executable", async () => {
    h = await harness();
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["preview"], set: { GREETING: "hi" }, unset: [] });
    const digest = await h.dynamicArtifact(projectId, "v1", { ...BINARY, entry: "bin/server", port: 8080 });
    await startPreview(h, projectId, digest);

    expect(h.world.created[0]?.source).toEqual({ kind: "image", reference: RUNTIME_CATALOG["linux-x64-v1"]!.image });
    expect(h.world.created[0]?.network).toEqual({ mode: "none" });
    expect(h.world.serveCalls[0]?.request).toMatchObject({
      argv: ["/app/bin/server"],
      cwd: "/app",
      port: 8080,
      env: { GREETING: "hi", PORT: "8080", HOST: "0.0.0.0", NODE_ENV: "production" },
    });
    expect(h.world.deliveries[0]).toMatchObject({ paths: ["bin/server", "client/index.html"], executables: ["bin/server"] });
  });

  test("a Bun app keeps its command and delivers nothing executable", async () => {
    h = await harness();
    const projectId = h.project();
    await startPreview(h, projectId, await h.dynamicArtifact(projectId, "v1"));
    expect(h.world.serveCalls[0]?.request.argv).toEqual(["bun", "--no-install", "/app/server/entry.mjs"]);
    expect(h.world.deliveries[0]?.executables).toEqual([]);
  });

  test("publishes, restarts after a crash in the same VM with the same command, and rolls back", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1", BINARY);
    const v2 = await published(h, projectId, "v2", BINARY);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }))).toMatchObject({ ok: true, changed: true });
    await settle(h);

    const before = h.world.serveCalls.length;
    const sandbox = h.world.running[0]!.id;
    h.world.crash(sandbox);
    await h.clock.advance(2_000);
    await settle(h);
    expect(h.world.serveCalls.slice(before).map((call) => [call.id, call.request.argv])).toEqual([[sandbox, ["/app/server"]]]);
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v2 });

    expect(await h.clock.until(h.supervisor.rollback({ projectId, toDigest: v1, expectedCurrentDigest: v2 }))).toMatchObject({ ok: true });
    await settle(h);
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v1 });
    expect(h.world.deliveries.every((delivery) => delivery.executables.join() === "server")).toBe(true);
  });

  const LOADER = "server: error while loading shared libraries: libfoo.so.1: cannot open shared object file\n";
  /** What BoxLite 0.16.4's source writes when `execve` refuses the program. */
  const REFUSED = "executable '/app/server' not found in $PATH\n";
  const HINT = "build it statically or against glibc";
  test.each([
    ["misses a shared library", "exit:127", "provision_failed", LOADER, false],
    ["cannot be executed (no ELF loader)", "exit:127", "provision_failed", REFUSED, true],
    ["is not permitted to run", "exit:126", "provision_failed", "executable '/app/server' does not have correct permissions\n", true],
    ["exits 127 without a word", "exit:127", "provision_failed", "", true],
    ["exits at once", "exit:2", "provision_failed", "panic: bad config\n", false],
    ["exits silently with another code", "exit:1", "provision_failed", "", false],
    ["never listens on the port", "timeout", "health_gate_failed", "listening on 127.0.0.1:9\n", false],
    ["meets a runtime that is unavailable", "unavailable", "provision_failed", "", false],
    ["meets a runtime conflict", "conflict", "provision_failed", "", false],
  ])("a release that %s keeps the old one serving, with the glibc hint only when the program never ran", async (_name, step, reason, printed, hinted) => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1", BINARY);
    const v2 = await published(h, projectId, "v2", BINARY);
    h.world.serveScript = [step];
    h.world.onServe = (id) => {
      if (printed !== "") h.world.emit(id, "stderr", printed);
    };
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }))).toMatchObject({ ok: false, reason });
    await settle(h);
    expect(pointer(projectId)).toBe(v1);
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v1 });
    expect(h.world.sandboxes.size).toBe(1); // the candidate's VM is gone
    const candidate = h.rollouts.list(projectId)[0]!.candidateInstanceId!;
    const log = await readFile(join(h.config.logDir, `${candidate}.log`), "utf8");
    expect(log).toContain(printed.trim());
    expect(log.includes(HINT)).toBe(hinted);
  });

  test("a Bun app that exits 127 silently gets no such hint", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "v1");
    h.world.serveScript = ["exit:127"];
    const { previewId } = await startPreview(h, projectId, digest);
    expect(await logsOfPreview(previewId)).not.toContain(HINT);
  });

  test("the logs of a broken preview show the loader's stderr", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "broken", BINARY);
    h.world.serveScript = ["exit:127"];
    h.world.onServe = (id) => h.world.emit(id, "stderr", LOADER);
    const { previewId } = await startPreview(h, projectId, digest);
    expect(await logsOfPreview(previewId)).toContain(LOADER.trim());
  });
});
