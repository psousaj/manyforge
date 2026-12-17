import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileState, removeEmptyBoxCgroups } from "./reconcile";
import { SANDBOX_ID, SandboxStateStore } from "./state";
import { harness, spec, type Harness } from "./testing/harness";

const harnesses: Harness[] = [];
const dirs: string[] = [];
function make(): Harness {
  const h = harness();
  harnesses.push(h);
  return h;
}
afterEach(() => {
  for (const h of harnesses.splice(0)) h.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function recordFiles(h: Harness): string[] {
  return readdirSync(join(h.stateDir, "sandboxes")).filter((entry) => entry.endsWith(".json"));
}

describe("startup reconciliation", () => {
  test("after a crash, owned sandboxes come back stopped and nothing is left running", async () => {
    const h = make();
    const first = await h.open();
    const running = await first.create(spec());
    await first.start(running.id);
    const idle = await first.create(spec({ owner: { projectId: "proj_1", deploymentId: "dep_2" } }));
    h.fake.crash();
    // Simulate SIGKILL: no close(), the lock stays behind with a dead holder.
    writeFileSync(join(h.stateDir, "runtime.lock"), JSON.stringify({ pid: 2 ** 22 + 99, startTicks: 1, bootId: "x" }));

    const second = await h.open();
    expect(second.reconciliation.markedStopped).toEqual([running.id]);
    expect(second.reconciliation.removedUnownedBoxes).toEqual([]);
    expect((await second.inspect(running.id)).state).toBe("stopped");
    expect((await second.inspect(idle.id)).state).toBe("created");
    expect(h.audit).toContain(`mark_stopped:${running.id}`);
    // Restarting after the crash is allowed and does not recreate the box.
    expect((await second.start(running.id)).state).toBe("running");
    await second.close();
  });

  test("removes boxes ManyForge does not own, including look-alike names and foreign ids", async () => {
    const h = make();
    const first = await h.open();
    const owned = await first.create(spec());
    await first.close();
    const rt = h.fake.runtime();
    await rt.create(spec() as never as Parameters<typeof rt.create>[0], "someone-elses-box");
    await rt.create(spec() as never as Parameters<typeof rt.create>[0], `sbx_${"0".repeat(32)}`); // our naming, no record
    const second = await h.open();
    expect(second.reconciliation.removedUnownedBoxes.length).toBe(2);
    expect([...h.fake.boxes.values()].map((box) => box.name)).toEqual([owned.id]);
  });

  test("a record pointing at a different box id is treated as not owned", async () => {
    const h = make();
    const first = await h.open();
    const owned = await first.create(spec());
    await first.close();
    const file = join(h.stateDir, "sandboxes", `${owned.id}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace(/"boxId":"[^"]+"/, '"boxId":"SomeOtherBox1"'));
    const second = await h.open();
    expect(second.reconciliation.removedUnownedBoxes.length).toBe(1);
    expect(second.reconciliation.removedOrphanRecords).toEqual([owned.id]);
    expect(h.fake.boxes.size).toBe(0);
    expect(recordFiles(h)).toEqual([]);
  });

  test("drops records whose box is gone and completes interrupted destroys", async () => {
    const h = make();
    const first = await h.open();
    const vanished = await first.create(spec());
    const dying = await first.create(spec({ owner: { projectId: "proj_1", deploymentId: "dep_2" } }));
    await first.close();
    h.fake.boxes.clear(); // box lost behind our back
    // An interrupted destroy: the intent is durable but the box is still there.
    const rt = h.fake.runtime();
    await rt.create(spec() as never as Parameters<typeof rt.create>[0], dying.id);
    const file = join(h.stateDir, "sandboxes", `${dying.id}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace('"lifecycle":"active"', '"lifecycle":"destroying"'));

    const second = await h.open();
    expect(second.reconciliation.removedOrphanRecords).toEqual([vanished.id]);
    expect(second.reconciliation.removedGoneBoxes).toEqual([dying.id]);
    expect(h.fake.boxes.size).toBe(0);
    expect(recordFiles(h)).toEqual([]);
    await expect(second.inspect(dying.id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("startup keeps a destroying record when its SDK box is removed but an observed process survives", async () => {
    const h = make();
    const first = await h.open();
    const created = await first.create(spec());
    await first.close();
    const recordPath = join(h.stateDir, "sandboxes", `${created.id}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    record.lifecycle = "destroying";
    record.observedProcesses = [{ pid: 4_000_011, startTicks: 23 }];
    writeFileSync(recordPath, JSON.stringify(record));
    const procRoot = join(h.root, "proc");
    const pidDir = join(procRoot, "4000011");
    mkdirSync(pidDir, { recursive: true });
    const fields = Array.from({ length: 20 }, () => "0");
    fields[0] = "S";
    fields[1] = "1";
    fields[19] = "23";
    writeFileSync(join(pidDir, "stat"), `4000011 (unrelated-worker) ${fields.join(" ")}\n`);

    const report = await reconcileState({
      runtime: h.fake.runtime() as never,
      store: new SandboxStateStore(h.stateDir),
      cgroupDirs: [],
      socketDirs: [],
      isOwnerLive: undefined,
      procRoot,
      audit: () => {},
    });

    expect(report.report.failures).toContain(created.id);
    expect(report.report.cleanupObligations.processes).toEqual([{ pid: 4_000_011, startTicks: 23 }]);
    expect(report.report.cleanupObligations.attributedOwners).toEqual([
      { projectId: "proj_1", deploymentId: "dep_1", purpose: "runtime" },
    ]);
    expect(report.records.get(created.id)?.observedProcesses).toEqual([{ pid: 4_000_011, startTicks: 23 }]);
    expect(recordFiles(h)).toEqual([`${created.id}.json`]);
    expect(h.fake.boxes.size).toBe(0);
  });

  test("destroys sandboxes whose owner the control plane no longer wants", async () => {
    const h = make();
    const first = await h.open();
    const kept = await first.create(spec());
    const gone = await first.create(spec({ owner: { projectId: "proj_1", deploymentId: "dep_gone" } }));
    await first.close();
    const seen: string[] = [];
    const second = await h.open({
      isOwnerLive: (owner, purpose) => {
        seen.push(`${owner.deploymentId}/${purpose}`);
        return owner.deploymentId !== "dep_gone";
      },
    });
    expect(second.reconciliation.removedGoneBoxes).toEqual([gone.id]);
    expect((await second.list()).map((info) => info.id)).toEqual([kept.id]);
    expect(seen.sort()).toEqual(["dep_1/runtime", "dep_gone/runtime"]);
  });

  test("a corrupt record is retained as global uncertainty while its SDK box is removed", async () => {
    const h = make();
    const first = await h.open();
    const owned = await first.create(spec());
    await first.close();
    writeFileSync(join(h.stateDir, "sandboxes", `${owned.id}.json`), "{broken");
    const second = await h.open();
    expect(second.reconciliation.removedCorruptRecords).toEqual([]);
    expect(existsSync(join(h.stateDir, "sandboxes", `${owned.id}.json`))).toBe(true);
    expect(second.reconciliation.cleanupObligations.unknown).toBe(true);
    expect(second.reconciliation.removedUnownedBoxes.length).toBe(1);
    expect(h.fake.boxes.size).toBe(0);
  });

  test("a record whose box was created but never recorded is adopted", async () => {
    const h = make();
    const first = await h.open();
    const created = await first.create(spec());
    await first.close();
    const file = join(h.stateDir, "sandboxes", `${created.id}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace(/"boxId":"[^"]+",/, ""));
    const second = await h.open();
    expect(second.reconciliation.removedUnownedBoxes).toEqual([]);
    expect((await second.inspect(created.id)).state).toBe("created");
  });

  test("a box still running at startup is stopped, and failed cleanups are reported, not fatal", async () => {
    const h = make();
    const first = await h.open();
    const created = await first.create(spec());
    await first.start(created.id);
    await first.close();
    const box = [...h.fake.boxes.values()][0]!;
    box.status = "running"; // a VM the reaper could not see
    const stubborn = await h.fake.runtime().create(spec() as never as Parameters<ReturnType<typeof h.fake.runtime>["create"]>[0], "foreign");
    void stubborn;
    h.fake.failures.set("remove", new Error("remove refused"));
    const second = await h.open();
    expect(second.reconciliation.stoppedRunningBoxes).toEqual([created.id]);
    expect(second.reconciliation.failures.length).toBe(1);
    expect(h.audit.some((entry) => entry.startsWith("cleanup_failed:"))).toBe(true);
    expect(h.fake.boxes.has([...h.fake.boxes.keys()].find((id) => h.fake.boxes.get(id)?.name === "foreign") as string)).toBe(true);
  });

  test("the lock is held while open and released by close", async () => {
    const h = make();
    const first = await h.open();
    await expect(h.open()).rejects.toMatchObject({ code: "conflict" });
    await first.close();
    const again = await h.open();
    await again.close();
  });

  test("a failed open releases the lock", async () => {
    const h = make();
    h.fake.failures.set("listInfo", new Error("db locked"));
    await expect(h.open()).rejects.toMatchObject({ code: "unavailable_runtime" });
    const ok = await h.open();
    await ok.close();
  });
});

describe("cgroup and socket cleanup", () => {
  test("removes only empty per-box cgroups that are not live boxes", () => {
    const root = mkdtempSync(join(tmpdir(), "mf-cg-"));
    dirs.push(root);
    const parent = join(root, "boxlite");
    for (const name of ["EmptyBox0001", "BusyBox00002", "LiveBox00003", "HasChild0004", "short"]) mkdirSync(join(parent, name), { recursive: true });
    writeFileSync(join(parent, "EmptyBox0001", "cgroup.procs"), "");
    writeFileSync(join(parent, "BusyBox00002", "cgroup.procs"), "123\n");
    writeFileSync(join(parent, "LiveBox00003", "cgroup.procs"), "");
    writeFileSync(join(parent, "HasChild0004", "cgroup.procs"), "");
    mkdirSync(join(parent, "HasChild0004", "child"));
    writeFileSync(join(parent, "short", "cgroup.procs"), "");
    // cgroupfs lets rmdir remove a directory that still shows control files; a plain directory cannot, so
    // the removal primitive is injected here. Production uses rmdir only (never a recursive delete).
    const removed = removeEmptyBoxCgroups([parent], new Set(["LiveBox00003"]), undefined, (path) =>
      rmSync(path, { recursive: true }),
    );
    expect(removed).toEqual([join(parent, "EmptyBox0001")]);
    expect(readdirSync(parent).sort()).toEqual(["BusyBox00002", "HasChild0004", "LiveBox00003", "short"]);
  });

  test("open removes stale socket directories of boxes it removed, and leaves other homes' alone", async () => {
    const h = make();
    const sockets = join(h.root, "bl-uid");
    const first = await h.open({ socketDirs: [sockets] });
    const created = await first.create(spec());
    await first.close();
    const boxId = [...h.fake.boxes.values()][0]!.id;
    h.fake.boxes.clear();
    const rt = h.fake.runtime();
    const foreign = await rt.create(spec() as never as Parameters<typeof rt.create>[0], "foreign");
    mkdirSync(join(sockets, foreign.id), { recursive: true });
    mkdirSync(join(sockets, "OtherHomeBox1"), { recursive: true });
    void created;
    void boxId;
    const second = await h.open({ socketDirs: [sockets] });
    expect(second.reconciliation.removedSocketDirs).toEqual([join(sockets, foreign.id)]);
    expect(readdirSync(sockets)).toEqual(["OtherHomeBox1"]);
  });
});

describe("state records", () => {
  test("ids are unguessable and safe as file names", async () => {
    const h = make();
    const runtime = await h.open();
    const info = await runtime.create(spec());
    expect(SANDBOX_ID.test(info.id)).toBe(true);
    expect(recordFiles(h)).toEqual([`${info.id}.json`]);
    await runtime.close();
  });
});
