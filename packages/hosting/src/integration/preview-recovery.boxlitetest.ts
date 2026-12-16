/**
 * Focused owner-run acceptance check for a real preview recovery after a controller SIGKILL.
 * Uses the real adapter, supervisor, SQLite, artifact store, Elysia guest, and preview gateway.
 * Run only on the authorized KVM host via experiments/m0/ovh/run-preview-recovery.sh.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Controller, here, record, work } from "./support";

const fixture = join(here, "..", "..", "fixtures", "out", "elysia-preview-recovery");
if (!existsSync(fixture)) {
  throw new Error("the preview recovery fixture is missing; run experiments/m0/ovh/build-preview-recovery-fixture.sh");
}

let controller: Controller | undefined;

const previewGatewayRequest = (gatewayPort: number, host: string, path: string, cookie?: string, timeoutMs = 20_000) => {
  const headers = new Headers({ host });
  if (cookie !== undefined) headers.set("cookie", cookie);
  return fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
};

/**
 * Waits (event-driven, bounded) for the supervisor to report this project's instance ready, failing fast on a provision
 * failure or exit, then makes one gateway request. No request loop and no fixed delay.
 */
async function readyPreview(c: Controller, projectId: string, host: string, cookie: string): Promise<Response> {
  const terminal = new Set(["ready", "provision_failed", "exited"]);
  const outcome = await c.waitForMatch(
    (event) =>
      event.event === "supervisor" && event.projectId === projectId && terminal.has(String(event.what)),
    "the preview instance to become ready",
    240_000,
  );
  if (outcome.what !== "ready") throw new Error(`preview instance did not become ready: ${String(outcome.what)}`);
  return previewGatewayRequest(c.gatewayPort, host, "/", cookie);
}

function processStartTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const startTicks = Number(fields[19]); // proc stat field 22; fields[0] starts at field 3.
    return Number.isSafeInteger(startTicks) ? startTicks : undefined;
  } catch {
    return undefined;
  }
}

async function waitForProcessExit(identity: { pid: number; startTicks: number }, timeoutMs: number): Promise<void> {
  const program = `
import os, select, sys
pid, expected, timeout_ms = map(int, sys.argv[1:])
def start_ticks(candidate):
    try:
        data = open(f"/proc/{candidate}/stat", encoding="utf-8").read()
        return int(data[data.rfind(")") + 2:].split()[19])
    except (FileNotFoundError, ProcessLookupError, ValueError, IndexError):
        return None
try:
    fd = os.pidfd_open(pid, 0)
except (ProcessLookupError, FileNotFoundError):
    sys.exit(0)
if start_ticks(pid) != expected:
    os.close(fd)
    sys.exit(0)
poller = select.poll()
poller.register(fd, select.POLLIN)
exited = bool(poller.poll(timeout_ms))
os.close(fd)
sys.exit(0 if exited else 1)
`;
  const waiter = Bun.spawn(["python3", "-c", program, String(identity.pid), String(identity.startTicks), String(timeoutMs)], {
    stderr: "pipe",
  });
  const exitCode = await waiter.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(waiter.stderr).text();
    throw new Error(`timed out waiting for controller child pid ${identity.pid} to exit${stderr ? `: ${stderr}` : ""}`);
  }
}

beforeAll(async () => {
  const parent = process.env.MANYFORGE_PREVIEW_RECOVERY_PARENT_DIR;
  const runDir = process.env.MANYFORGE_PREVIEW_RECOVERY_RUN_DIR;
  if (parent === undefined || runDir === undefined || !parent.startsWith("/") || !runDir.startsWith("/")) {
    throw new Error("run only through the preview recovery coordinator with parent/run directories set");
  }
  if (resolve(work) !== resolve(runDir, "work") || basename(resolve(runDir)).startsWith("run.") === false) {
    throw new Error("MANYFORGE_HOSTING_KVM_DIR must be the fresh work child of the unique preview recovery run directory");
  }
  if (!resolve(runDir).startsWith(`${resolve(parent)}/`)) {
    throw new Error("preview recovery run directory must be inside its validated parent directory");
  }
  if (existsSync(work)) throw new Error("refusing to reuse an existing preview recovery work directory");
  await mkdir(work, { mode: 0o700 });
  await mkdir(join(work, "home", ".local", "share"), { recursive: true });
  await mkdir(join(work, "tmp"), { recursive: true });
});

afterAll(async () => {
  await controller?.shutdown();
});

test("a preview stays gateway-routable after controller crash recovery and is deleted cleanly", async () => {
  const first = await Controller.start("preview-recovery-first");
  controller = first;

  const runtimeOpen = first.events.find((event) => event.event === "runtime_open");
  expect(runtimeOpen).toMatchObject({
    limits: {
      maxSandboxes: 1,
      maxTotalMemoryMiB: 256,
      maxCpuCount: 1,
      maxMemoryMiB: 256,
      maxDiskMiB: 1024,
    },
  });

  const projectId = (await first.call("project")).id as string;
  const uploaded = await first.call("upload", { projectId, dir: fixture });
  const approved = await first.call("approve", { projectId, digest: uploaded.digest });
  expect(approved.previewGenerationId).toBeGreaterThan(0);

  const started = await first.call("previewCreated", {
    previewId: approved.previewId,
    previewGenerationId: approved.previewGenerationId,
    projectId,
    digest: uploaded.digest,
    expiresAt: approved.expiresAt,
  });
  expect(started).toMatchObject({ ok: true, state: "starting" });

  const access = await first.call("mintToken", {
    previewId: approved.previewId,
    expiresAt: approved.expiresAt,
  });
  const exchange = await previewGatewayRequest(first.gatewayPort, access.previewHost, `/?mf_token=${access.token}`);
  expect(exchange.status).toBe(303);
  const cookie = (exchange.headers.get("set-cookie") ?? "").split(";")[0] as string;
  expect(cookie.startsWith("__Host-mf_preview=")).toBe(true);

  const beforeCrash = await readyPreview(first, projectId, access.previewHost, cookie);
  expect(beforeCrash.status).toBe(200);
  expect(await beforeCrash.json()).toMatchObject({ marker: "preview-recovery-v1" });
  expect(await first.call("status")).toMatchObject({
    capacity: { used: 1, max: 1, memoryMiB: 256, maxMemoryMiB: 256 },
  });
  const oldVmProcesses = await first.call("controllerChildren") as Array<{ pid: number; startTicks: number }>;
  expect(oldVmProcesses.length).toBeGreaterThan(0);
  const oldVmProcess = oldVmProcesses[0];
  expect(oldVmProcess).toBeDefined();
  expect(processStartTicks(oldVmProcess!.pid)).toBe(oldVmProcess!.startTicks);
  record("preview-recovery-before-crash", {
    previewGenerationId: approved.previewGenerationId,
    status: beforeCrash.status,
    gatewayPort: first.gatewayPort,
    vmPid: oldVmProcess!.pid,
    boxliteChildCount: oldVmProcesses.length,
  });

  await first.kill9();
  for (const identity of oldVmProcesses) await waitForProcessExit(identity, 15_000);
  const recoveredController = await Controller.start("preview-recovery-second");
  controller = recoveredController;
  const runtimeAfterRestart = recoveredController.events.find((event) => event.event === "runtime_open");
  expect(runtimeAfterRestart).toMatchObject({ limits: runtimeOpen?.limits });

  const reconciled = recoveredController.events.find((event) => event.event === "reconciled") as
    | { ms: number; report: Record<string, unknown> }
    | undefined;
  expect(reconciled?.report).toMatchObject({ previewsPaused: [] });
  expect(reconciled?.report.previewsRecreated).toHaveLength(1);

  const afterCrash = await readyPreview(recoveredController, projectId, access.previewHost, cookie);
  expect(afterCrash.status).toBe(200);
  expect(await afterCrash.json()).toMatchObject({ marker: "preview-recovery-v1" });
  const readyInstance = (await recoveredController.call("instances", { projectId }))
    .find((instance: { kind: string; status: string; previewGenerationId: number | null }) =>
      instance.kind === "preview" && instance.status === "ready" && instance.previewGenerationId === approved.previewGenerationId,
    );
  expect(readyInstance).toBeDefined();
  expect(await recoveredController.call("status")).toMatchObject({
    capacity: { used: 1, max: 1, memoryMiB: 256, maxMemoryMiB: 256 },
  });
  record("preview-recovery-after-crash", {
    previewGenerationId: approved.previewGenerationId,
    status: afterCrash.status,
    reconciliation: reconciled,
  });

  const deleted = await recoveredController.call("deletePreview", {
    projectId,
    previewId: approved.previewId,
    previewGenerationId: approved.previewGenerationId,
  });
  expect(deleted).toMatchObject({ deleted: true });
  expect(await recoveredController.call("status")).toMatchObject({
    capacity: { used: 0, max: 1, memoryMiB: 0, maxMemoryMiB: 256 },
  });
  const unavailable = await previewGatewayRequest(recoveredController.gatewayPort, access.previewHost, "/", cookie);
  expect(unavailable.status).toBe(404);
  expect(await recoveredController.call("controllerChildren")).toEqual([]);
  record("preview-recovery-delete-cleanup", {
    previewGenerationId: approved.previewGenerationId,
    gatewayStatus: unavailable.status,
    capacity: (await recoveredController.call("status")).capacity,
  });
});
