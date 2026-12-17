import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostingRuntime } from "./types";
import { startupCleanupGate } from "./startup-cleanup";
import { BoxliteSandboxRuntime } from "@manyforge/boxlite-runtime";
import { FakeBoxliteError } from "../../boxlite-runtime/src/testing/fake-sdk";
import { harness as adapterHarness, spec } from "../../boxlite-runtime/src/testing/harness";
import { harness, type Harness } from "./testing/harness";

type AdapterHarness = ReturnType<typeof adapterHarness>;
const adapterHarnesses: AdapterHarness[] = [];
const hosts: Harness[] = [];
const adapters: BoxliteSandboxRuntime[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.cleanup();
  for (const adapter of adapters.splice(0)) await adapter.close();
  for (const testHarness of adapterHarnesses.splice(0)) testHarness.cleanup();
});

async function supervisorFor(adapter: BoxliteSandboxRuntime): Promise<{ host: Harness; projectId: string }> {
  const host = await harness({
    runtime: adapter as unknown as HostingRuntime,
    startupCleanupUnknown: adapter.reconciliation.failures.length > 0 || adapter.reconciliation.survivingProcesses.length > 0,
  });
  hosts.push(host);
  const projectId = host.project();
  await host.supervisor.reconcile();
  return { host, projectId };
}

async function expectWritersBlocked(host: Harness, projectId: string): Promise<void> {
  await expect(host.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote"))
    .rejects.toThrow(/startup sandbox cleanup is unconfirmed/);
}

async function recheck(host: Harness): Promise<void> {
  host.supervisor.recheckStartupCleanup();
  await host.supervisor.idle();
}

function procStat(pid: number, startTicks: number): string {
  const fields = Array.from({ length: 20 }, () => "0");
  fields[0] = "S";
  fields[1] = "1";
  fields[11] = "0";
  fields[12] = "0";
  fields[19] = String(startTicks);
  return `${pid} (unrelated-worker) ${fields.join(" ")}\n`;
}

function addObservedDestroy(
  procRoot: string,
  pid: number,
  stat: string,
): void {
  mkdirSync(join(procRoot, String(process.pid)), { recursive: true });
  writeFileSync(join(procRoot, String(process.pid), "stat"), readFileSync(`/proc/${process.pid}/stat`));
  mkdirSync(join(procRoot, String(pid)), { recursive: true });
  writeFileSync(join(procRoot, String(pid), "stat"), stat);
}

function initializeProcRoot(testHarness: AdapterHarness, procRoot: string): void {
  mkdirSync(join(procRoot, String(process.pid)), { recursive: true });
  writeFileSync(join(procRoot, String(process.pid), "stat"), readFileSync(`/proc/${process.pid}/stat`));
}

describe("startup cleanup obligations gate managed writers through the supervisor", () => {
  test("retries a failed removal of an unrecorded SDK box and remains blocked until confirmed gone", async () => {
    const testHarness = adapterHarness();
    adapterHarnesses.push(testHarness);
    const foreign = await testHarness.fake.runtime().create({} as never, "unowned-box");
    testHarness.fake.failures.set("remove", new FakeBoxliteError("internal", "remove rejected"));
    let adapter = await testHarness.open();
    adapters.push(adapter);
    expect(adapter.reconciliation.failures).toContain(foreign.id);
    testHarness.fake.persistentFailures.set("remove", new FakeBoxliteError("internal", "still busy"));
    await adapter.close();
    adapters.pop();
    adapter = await testHarness.open();
    adapters.push(adapter);
    expect(adapter.reconciliation.cleanupObligations.sdkBoxIds).toContain(foreign.id);

    const { host, projectId } = await supervisorFor(adapter);
    await expectWritersBlocked(host, projectId);
    await recheck(host);
    await expectWritersBlocked(host, projectId);
    expect(testHarness.fake.boxes.has(foreign.id)).toBe(true);

    testHarness.fake.persistentFailures.delete("remove");
    await recheck(host);
    expect(testHarness.fake.boxes.has(foreign.id)).toBe(false);
    await expect(host.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote")).resolves.toBe("wrote");
  });

  test("checks persisted observed process identities even when startup discovery cannot identify them", async () => {
    const testHarness = adapterHarness();
    adapterHarnesses.push(testHarness);
    const procRoot = join(testHarness.root, "proc");
    initializeProcRoot(testHarness, procRoot);
    const first = await testHarness.open({ procRoot });
    const created = await first.create(spec());
    await first.close();
    const recordPath = join(testHarness.stateDir, "sandboxes", `${created.id}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    record.lifecycle = "destroying";
    const pid = 4_000_021;
    record.observedProcesses = [{ pid, startTicks: 77 }];
    writeFileSync(recordPath, JSON.stringify(record));
    addObservedDestroy(procRoot, pid, procStat(pid, 77));

    const adapter = await testHarness.open({ procRoot });
    adapters.push(adapter);
    expect(adapter.reconciliation.survivingProcesses).toContain(pid);
    const unrelated = await adapter.create(spec({
      owner: { projectId: "proj_2", deploymentId: "dep_2" },
    }));
    expect(unrelated.spec.owner.projectId).toBe("proj_2");
    await adapter.destroy(unrelated.id);
    const startupCleanup = startupCleanupGate(adapter.reconciliation.cleanupObligations, (deploymentId) =>
      deploymentId === "dep_1" ? { projectId: "proj_1", kind: "production" } : undefined,
    );
    expect(startupCleanup).toEqual({ unknown: false, blockedScopes: ["proj_1/production"] });
    const host = await harness({
      runtime: adapter as unknown as HostingRuntime,
      startupCleanupUnknown: startupCleanup.unknown,
      startupCleanupBlockedScopes: startupCleanup.blockedScopes,
    });
    hosts.push(host);
    await host.supervisor.reconcile();
    await expectWritersBlocked(host, "proj_1");
    await expect(host.supervisor.withCredentialMaintenance("proj_2", "production", async () => "wrote"))
      .resolves.toBe("wrote");
    const projectId = "proj_1";
    await recheck(host);
    await expectWritersBlocked(host, projectId);

    rmSync(join(procRoot, String(pid)), { recursive: true, force: true });
    await recheck(host);
    await expect(host.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote")).resolves.toBe("wrote");
  });

  test("keeps writers blocked when a process stat is unreadable, then resolves after absence is confirmed", async () => {
    const testHarness = adapterHarness();
    adapterHarnesses.push(testHarness);
    const procRoot = join(testHarness.root, "proc");
    initializeProcRoot(testHarness, procRoot);
    const first = await testHarness.open({ procRoot });
    const created = await first.create(spec());
    await first.close();
    const recordPath = join(testHarness.stateDir, "sandboxes", `${created.id}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    record.lifecycle = "destroying";
    const pid = 4_000_022;
    record.observedProcesses = [{ pid, startTicks: 88 }];
    writeFileSync(recordPath, JSON.stringify(record));
    addObservedDestroy(procRoot, pid, procStat(pid, 88));
    const statPath = join(procRoot, String(pid), "stat");
    rmSync(statPath);
    mkdirSync(statPath);

    const adapter = await testHarness.open({ procRoot });
    adapters.push(adapter);
    const { host, projectId } = await supervisorFor(adapter);
    await expectWritersBlocked(host, projectId);
    await recheck(host);
    await expectWritersBlocked(host, projectId);

    rmSync(join(procRoot, String(pid)), { recursive: true, force: true });
    await recheck(host);
    await expect(host.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote")).resolves.toBe("wrote");
  });

  test("keeps writers blocked when first process capture is unreadable even after the SDK box disappears", async () => {
    const testHarness = adapterHarness();
    adapterHarnesses.push(testHarness);
    const procRoot = join(testHarness.root, "proc");
    initializeProcRoot(testHarness, procRoot);
    const adapter = await testHarness.open({ procRoot });
    adapters.push(adapter);
    const created = await adapter.create(spec());
    await adapter.start(created.id);
    const box = testHarness.fake.boxes.values().next().value;
    if (box?.pid === undefined) throw new Error("fake BoxLite process missing");

    const statPath = join(procRoot, String(box.pid), "stat");
    mkdirSync(statPath, { recursive: true });
    await expect(adapter.destroy(created.id)).rejects.toMatchObject({ code: "unavailable_runtime" });
    expect(testHarness.fake.boxes.size).toBe(0);

    await adapter.close();
    adapters.pop();
    const reopened = await testHarness.open({ procRoot });
    adapters.push(reopened);
    expect(reopened.reconciliation.cleanupObligations.uninspectableProcesses).toContainEqual({
      pid: box.pid,
      sdkBoxId: box.id,
    });
    const { host, projectId } = await supervisorFor(reopened);
    await expectWritersBlocked(host, projectId);
    await recheck(host);
    await expectWritersBlocked(host, projectId);

    rmSync(statPath, { recursive: true, force: true });
    writeFileSync(statPath, procStat(box.pid, 99));
    await recheck(host);
    await expectWritersBlocked(host, projectId);
    rmSync(join(procRoot, String(box.pid)), { recursive: true, force: true });
    await recheck(host);
    await expect(host.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote")).resolves.toBe("wrote");
  });
});
