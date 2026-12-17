import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandboxError, type SandboxCreateSpec } from "@manyforge/sandbox";
import { allowlistContains } from "./network";
import { FakeBoxliteError } from "./testing/fake-sdk";
import { LIMITS, harness, spec, type Harness } from "./testing/harness";

const harnesses: Harness[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
function make(): Harness {
  const h = harness();
  harnesses.push(h);
  return h;
}
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const h of harnesses.splice(0)) h.cleanup();
});

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<SandboxError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe(code as never);
    return error as SandboxError;
  }
  throw new Error(`expected ${code}`);
}

const execOptions = { timeoutMs: 2000, maxOutputBytes: 4096 };

describe("capabilities and spec policy", () => {
  test("reports exactly what it enforces", async () => {
    const runtime = await make().open();
    expect(await runtime.capabilities()).toEqual({
      exec: true, copy_in: true, copy_out: true, expose_port: true, stats: true, serve: true,
      volumes: false, network_allowlist: false, network_none: true, network_public_internet: true,
      network_private_address: true,
    });
  });

  test("rejects volumes and host:port allowlists instead of weakening them", async () => {
    const h = make();
    const runtime = await h.open();
    await expect(runtime.create(spec({ volumes: [{ projectId: "proj_1", volumeId: "v", mountPath: "/d", readOnly: false }] }))).rejects.toMatchObject({
      detail: { code: "unsupported_capability", capability: "volumes" },
    });
    await expect(runtime.create(spec({ network: { mode: "allowlist", destinations: [{ host: "1.1.1.1", port: 443 }] } }))).rejects.toMatchObject({
      detail: { code: "unsupported_capability", capability: "network_allowlist" },
    });
    expect(h.fake.createCalls).toEqual([]);
  });

  test("rejects structurally invalid specs before touching BoxLite", async () => {
    const h = make();
    const runtime = await h.open();
    await rejectsWith(runtime.create(spec({ source: { kind: "image", reference: "alpine:latest" } })), "invalid_spec");
    expect(h.fake.createCalls).toEqual([]);
  });

  test("enforces operator ceilings and the whole-GiB disk granularity as invalid_spec", async () => {
    const h = make();
    const runtime = await h.open();
    const base = spec().resources;
    const cases: Array<[Partial<typeof base>, string]> = [
      [{ cpuCount: 3 }, "resources.cpuCount"],
      [{ memoryMiB: 64 }, "resources.memoryMiB"],
      [{ memoryMiB: 1024 }, "resources.memoryMiB"],
      [{ diskMiB: 1500 }, "resources.diskMiB"],
      [{ diskMiB: 4096 }, "resources.diskMiB"],
      [{ maxLifetimeSeconds: 7200 }, "resources.maxLifetimeSeconds"],
    ];
    for (const [override, field] of cases) {
      const error = await rejectsWith(runtime.create(spec({ resources: { ...base, ...override } })), "invalid_spec");
      expect(error.detail).toMatchObject({ issues: [{ field }] });
    }
    expect(h.fake.createCalls).toEqual([]);
  });

  test("artifact sources need a digest-pinned base image", async () => {
    const h = make();
    const artifact = spec({ source: { kind: "artifact", artifactId: "art_1", sha256: "b".repeat(64) } });
    await rejectsWith((await h.open()).create(artifact), "invalid_spec");
    const base = `registry.example/bun@sha256:${"c".repeat(64)}`;
    const h2 = make();
    const runtime = await h2.open({ artifactBaseImage: base });
    await runtime.create(artifact);
    expect(h2.fake.createCalls[0]?.image).toBe(base);
    await expect(make().open({ artifactBaseImage: "bun:latest" })).rejects.toThrow(RangeError);
  });

  test("refuses ambiguous operator configuration", async () => {
    const h = make();
    await expect(h.open({ limits: { ...LIMITS, maxSandboxes: 0 } })).rejects.toThrow(RangeError);
    await expect(h.open({ stateDir: join(h.homeDir, "state") })).rejects.toThrow(RangeError);
    await expect(h.open({ homeDir: "relative" })).rejects.toThrow(RangeError);
    await expect(h.open({ jailerEnabled: undefined as never })).rejects.toThrow(RangeError);
    await expect(h.open({ extraExcludedAddresses: ["not-an-ip"] })).rejects.toThrow(RangeError);
    // None of those attempts may leave the lock behind.
    await (await h.open()).close();
  });
});

describe("BoxLite options", () => {
  test("every box gets explicit limits, no detach, no implicit removal and the configured jailer mode", async () => {
    const h = make();
    const runtime = await h.open({ jailerEnabled: true });
    await runtime.create(spec({ resources: { cpuCount: 2, memoryMiB: 512, diskMiB: 2048, maxLifetimeSeconds: 600 } }));
    const options = h.fake.createCalls[0]!;
    expect(options).toMatchObject({ cpus: 2, memoryMib: 512, diskSizeGb: 2, autoRemove: false, detach: false, security: { jailerEnabled: true } });
    expect("detach" in options && options.detach).toBe(false);
    // The image's own main process is never trusted to stay alive (an exited main process breaks exec).
    expect(options).toMatchObject({ entrypoint: ["sleep"], cmd: ["infinity"] });
  });

  test("the keep-alive command is configurable and validated", async () => {
    const h = make();
    await (await h.open({ keepAliveCommand: ["tail", "-f", "/dev/null"] })).create(spec());
    expect(h.fake.createCalls[0]).toMatchObject({ entrypoint: ["tail"], cmd: ["-f", "/dev/null"] });
    await expect(make().open({ keepAliveCommand: [""] as never })).rejects.toThrow(RangeError);
  });

  test("network none without ports has no network at all", async () => {
    const h = make();
    await (await h.open()).create(spec());
    expect(h.fake.createCalls[0]?.network).toEqual({ outbound: { mode: "disabled" } });
    expect(h.fake.createCalls[0]?.ports).toBeUndefined();
  });

  test("network none with ports is deny-all through the sink allowlist, ports bound to loopback only", async () => {
    const h = make();
    await (await h.open()).create(spec({ ports: [3000, 8080] }));
    const options = h.fake.createCalls[0]!;
    expect(options.network).toEqual({ outbound: { mode: "enabled", allowNet: ["192.0.2.1/32"] } });
    expect(options.ports).toEqual([
      { guestPort: 3000, protocol: "tcp", hostIp: "127.0.0.1" },
      { guestPort: 8080, protocol: "tcp", hostIp: "127.0.0.1" },
    ]);
  });

  test("public_internet is the CIDR complement minus private ranges, discovered host addresses and configured ones", async () => {
    const h = make();
    await (await h.open()).create(spec({ network: { mode: "public_internet" } }));
    const outbound = h.fake.createCalls[0]!.network.outbound;
    expect(outbound.mode).toBe("enabled");
    const allow = outbound.mode === "enabled" ? outbound.allowNet : [];
    expect(allowlistContains(allow, "1.1.1.1")).toBe(true);
    for (const blocked of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "127.0.0.1", "224.0.0.1", "203.0.113.77"]) {
      expect(allowlistContains(allow, blocked)).toBe(false);
    }
    expect(JSON.stringify(allow)).not.toContain("example.com"); // never a hostname rule
  });

  const GATE = "10.250.47.2";
  const allowNetOf = (h: Harness): string[] => {
    const outbound = h.fake.createCalls[0]!.network.outbound;
    return outbound.mode === "enabled" ? outbound.allowNet : [];
  };

  test("none with ports and private addresses allows exactly those /32s, replacing the sink", async () => {
    const h = make();
    await (await h.open()).create(spec({ ports: [3000], network: { mode: "none", privateAddresses: [GATE, "172.20.0.9"] } }));
    expect(h.fake.createCalls[0]?.network).toEqual({ outbound: { mode: "enabled", allowNet: [`${GATE}/32`, "172.20.0.9/32"] } });
    expect(h.fake.createCalls[0]?.ports).toEqual([{ guestPort: 3000, protocol: "tcp", hostIp: "127.0.0.1" }]);
  });

  test("none with ports and an empty private list keeps the deny-all sink", async () => {
    const h = make();
    await (await h.open()).create(spec({ ports: [3000], network: { mode: "none", privateAddresses: [] } }));
    expect(h.fake.createCalls[0]?.network).toEqual({ outbound: { mode: "enabled", allowNet: ["192.0.2.1/32"] } });
  });

  test("none without ports but with a private address gets a NIC restricted to it; with none it stays disabled", async () => {
    const h = make();
    await (await h.open()).create(spec({ network: { mode: "none", privateAddresses: [GATE] } }));
    expect(h.fake.createCalls[0]?.network).toEqual({ outbound: { mode: "enabled", allowNet: [`${GATE}/32`] } });
    expect(h.fake.createCalls[0]?.ports).toBeUndefined();
    const h2 = make();
    await (await h2.open()).create(spec({ network: { mode: "none", privateAddresses: [] } }));
    expect(h2.fake.createCalls[0]?.network).toEqual({ outbound: { mode: "disabled" } });
  });

  test("public_internet plus private addresses is the public complement plus those /32s, nothing else private", async () => {
    const h = make();
    await (await h.open()).create(spec({ network: { mode: "public_internet", privateAddresses: [GATE] } }));
    const allow = allowNetOf(h);
    expect(allow).toContain(`${GATE}/32`);
    expect(allow.at(-1)).toBe(`${GATE}/32`);
    expect(allowlistContains(allow, GATE)).toBe(true);
    expect(allowlistContains(allow, "1.1.1.1")).toBe(true);
    for (const blocked of ["10.250.47.1", "10.250.47.3", "10.250.47.11", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "127.0.0.1", "192.168.127.254"]) {
      expect(allowlistContains(allow, blocked)).toBe(false);
    }
  });

  test("refuses an address of this host or container and the guest's virtual network", async () => {
    const h = make();
    const runtime = await h.open({ extraExcludedAddresses: ["10.250.47.3"] });
    for (const address of ["10.250.47.3", "192.168.127.1", "192.168.127.254"]) {
      const error = await rejectsWith(runtime.create(spec({ network: { mode: "none", privateAddresses: [GATE, address] } })), "invalid_spec");
      expect(error.detail).toEqual({ code: "invalid_spec", issues: [{ field: "network.privateAddresses[1]", reason: "invalid_destination" }] });
      expect(error.message).not.toContain(address);
    }
    expect(h.fake.createCalls).toEqual([]);
  });

  test("refuses malformed private addresses before BoxLite is called", async () => {
    const h = make();
    const runtime = await h.open();
    for (const privateAddresses of [["1.1.1.1"], ["10.0.0.0/8"], ["10.0.0.1/32"], ["example.com"], ["10.0.0.01"], ["::1"], ["10.0.0.1", "10.0.0.1"], ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4", "10.0.0.5"]]) {
      await rejectsWith(runtime.create(spec({ network: { mode: "public_internet", privateAddresses } })), "invalid_spec");
    }
    expect(h.fake.createCalls).toEqual([]);
  });

  test("a private address makes a different spec for the same owner a conflict, the same spec is the same sandbox", async () => {
    const h = make();
    const runtime = await h.open();
    const first = await runtime.create(spec({ network: { mode: "none", privateAddresses: [GATE] } }));
    expect((await runtime.create(spec({ network: { mode: "none", privateAddresses: [GATE] } }))).id).toBe(first.id);
    await rejectsWith(runtime.create(spec({ network: { mode: "none" } })), "conflict");
  });
});

describe("lifecycle", () => {
  test("create returns a created sandbox; start, stop and destroy are idempotent", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    expect(created.state).toBe("created");
    expect(created.endpoints).toEqual([]);
    expect((await runtime.start(created.id)).state).toBe("running");
    expect((await runtime.start(created.id)).state).toBe("running");
    expect((await runtime.stop(created.id)).state).toBe("stopped");
    expect((await runtime.stop(created.id)).state).toBe("stopped");
    expect((await runtime.start(created.id)).state).toBe("running");
    await runtime.destroy(created.id);
    await runtime.destroy(created.id);
    await runtime.destroy("sbx_" + "0".repeat(32));
    expect(h.fake.boxes.size).toBe(0);
    expect(readdirSync(join(h.stateDir, "sandboxes"))).toEqual([]);
    await rejectsWith(runtime.inspect(created.id), "not_found");
    await rejectsWith(runtime.start(created.id), "not_found");
    await rejectsWith(runtime.stop("nope"), "not_found");
  });

  test("keeps the box handle for the sandbox's whole life instead of re-fetching it per operation", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    h.fake.execHandler = () => ({ exitCode: 0 });
    for (let i = 0; i < 5; i += 1) await runtime.exec(created.id, ["true"], execOptions);
    await runtime.stats(created.id).catch(() => undefined);
    await runtime.stop(created.id);
    await runtime.start(created.id);
    await runtime.destroy(created.id);
    // Created in this process: the create() handle serves everything until stop() invalidates it, then one
    // fresh handle is fetched for the restart and reused.
    expect(h.fake.getCalls).toBe(1);

    const other = await runtime.create(spec({ owner: { projectId: "proj_1", deploymentId: "dep_2" } }));
    await runtime.close();
    const reopened = await h.open();
    const getsBefore = h.fake.getCalls;
    await reopened.start(other.id);
    for (let i = 0; i < 3; i += 1) await reopened.exec(other.id, ["true"], execOptions);
    await reopened.stop(other.id);
    // After a restart the handle is fetched once per sandbox and then reused.
    expect(h.fake.getCalls - getsBefore).toBe(1);
  });

  test("create is idempotent for the same owner, purpose and spec, and conflicts for a different spec", async () => {
    const h = make();
    const runtime = await h.open();
    const [a, b] = await Promise.all([runtime.create(spec()), runtime.create(spec())]);
    expect(b.id).toBe(a.id);
    expect(h.fake.createCalls.length).toBe(1);
    expect((await runtime.create(spec())).id).toBe(a.id);
    await rejectsWith(runtime.create(spec({ resources: { cpuCount: 1, memoryMiB: 512, diskMiB: 1024, maxLifetimeSeconds: 600 } })), "conflict");
    const other = await runtime.create(spec({ purpose: "build" }));
    expect(other.id).not.toBe(a.id);
    await runtime.destroy(a.id);
    expect((await runtime.create(spec())).id).not.toBe(a.id);
  });

  test("capacity is enforced before BoxLite is called", async () => {
    const h = make();
    const runtime = await h.open();
    const resources = { cpuCount: 1, memoryMiB: 400, diskMiB: 1024, maxLifetimeSeconds: 600 };
    const mk = (n: number): SandboxCreateSpec => spec({ owner: { projectId: "proj_1", deploymentId: `dep_${n}` }, resources });
    await runtime.create(mk(1));
    await runtime.create(mk(2));
    await rejectsWith(runtime.create(mk(3)), "capacity_exhausted"); // 1200 MiB > 1024 MiB total
    const small = { ...resources, memoryMiB: 128 };
    await runtime.create(spec({ owner: { projectId: "proj_1", deploymentId: "dep_9" }, resources: small }));
    await rejectsWith(runtime.create(spec({ owner: { projectId: "proj_1", deploymentId: "dep_10" }, resources: small })), "capacity_exhausted"); // 3 sandboxes
    expect(h.fake.createCalls.length).toBe(3);
  });

  test("a destroying allocation retains adapter capacity until removal is confirmed", async () => {
    const h = make();
    const runtime = await h.open({ limits: { ...LIMITS, maxSandboxes: 1 } });
    const first = await runtime.create(spec());
    h.fake.failures.set("remove", new FakeBoxliteError("internal", "remove refused"));
    await rejectsWith(runtime.destroy(first.id), "unavailable_runtime");
    await rejectsWith(
      runtime.create(spec({ owner: { projectId: "proj_2", deploymentId: "dep_other" } })),
      "capacity_exhausted",
    );

    await runtime.destroy(first.id);
    const replacement = await runtime.create(spec({ owner: { projectId: "proj_2", deploymentId: "dep_other" } }));
    expect(replacement.id).not.toBe(first.id);
    expect(h.fake.boxes.size).toBe(1);
  });

  test("a failed BoxLite create leaves no record and no box, and maps the error", async () => {
    const h = make();
    const runtime = await h.open();
    h.fake.failures.set("create", new FakeBoxliteError("engine_unavailable", "engine reported an error: The VM failed to start."));
    await rejectsWith(runtime.create(spec()), "unavailable_runtime");
    expect(readdirSync(join(h.stateDir, "sandboxes"))).toEqual([]);
    expect(h.fake.boxes.size).toBe(0);
    expect((await runtime.create(spec())).state).toBe("created");
  });

  test("a create that exceeds its bound times out and is cleaned up once BoxLite finishes", async () => {
    const h = make();
    h.fake.createDelayMs = 150;
    const runtime = await h.open({ createTimeoutMs: 40 });
    await rejectsWith(runtime.create(spec()), "timeout");
    await Bun.sleep(400);
    expect(h.fake.boxes.size).toBe(0);
    expect(readdirSync(join(h.stateDir, "sandboxes"))).toEqual([]);
  });

  test("a timed-out SDK create retains capacity until the late create is removed", async () => {
    const h = make();
    let releaseCreate!: () => void;
    h.fake.createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const runtime = await h.open({ createTimeoutMs: 30, limits: { ...LIMITS, maxSandboxes: 1 } });
    await rejectsWith(runtime.create(spec()), "timeout");

    await rejectsWith(
      runtime.create(spec({ owner: { projectId: "proj_2", deploymentId: "dep_2" } })),
      "capacity_exhausted",
    );
    releaseCreate();
    await Bun.sleep(100);
    expect(h.fake.boxes.size).toBe(0);
    expect(readdirSync(join(h.stateDir, "sandboxes"))).toEqual([]);
    await expect(runtime.create(spec({ owner: { projectId: "proj_2", deploymentId: "dep_2" } }))).resolves.toMatchObject({
      state: "created",
    });
  });

  test("a timed-out create retains its slot after late cleanup rejects and releases it only after retry", async () => {
    const h = make();
    let releaseCreate!: () => void;
    let removeAttempted!: () => void;
    const createGate = new Promise<void>((resolve) => (releaseCreate = resolve));
    const removeEntered = new Promise<void>((resolve) => (removeAttempted = resolve));
    h.fake.createGate = createGate;
    h.fake.onRemove = () => removeAttempted();
    const runtime = await h.open({ createTimeoutMs: 30, limits: { ...LIMITS, maxSandboxes: 1 } });
    await rejectsWith(runtime.create(spec()), "timeout");
    const [recordFile] = readdirSync(join(h.stateDir, "sandboxes"));
    if (recordFile === undefined) throw new Error("timed-out create reservation was not persisted");
    const sandboxId = recordFile.replace(/\.json$/, "") as never;

    h.fake.failures.set("remove", new FakeBoxliteError("internal", "late remove rejected"));
    releaseCreate();
    await removeEntered;
    await Bun.sleep(0);
    expect(h.fake.boxes.size).toBe(1);
    expect(JSON.parse(readFileSync(join(h.stateDir, "sandboxes", recordFile), "utf8")).lifecycle).toBe("destroying");
    await rejectsWith(
      runtime.create(spec({ owner: { projectId: "proj_2", deploymentId: "dep_2" } })),
      "capacity_exhausted",
    );

    await runtime.destroy(sandboxId);
    expect(h.fake.boxes.size).toBe(0);
    expect(readdirSync(join(h.stateDir, "sandboxes"))).toEqual([]);
    await expect(runtime.create(spec({ owner: { projectId: "proj_2", deploymentId: "dep_2" } }))).resolves.toMatchObject({
      state: "created",
    });
  });

  test("start, stop and destroy failures are typed and never leak SDK text", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    h.fake.failures.set("start", new FakeBoxliteError("config_error", "configuration error: Cause: AppArmor restricts user namespaces /home/tenant/x"));
    const error = await rejectsWith(runtime.start(created.id), "unavailable_runtime");
    expect(error.message).not.toContain("AppArmor");
    expect(error.message).not.toContain("tenant");
    expect(h.diagnostics.join(" ")).not.toContain("AppArmor");
    expect((await runtime.inspect(created.id)).state).toBe("created");
    await runtime.start(created.id);
    h.fake.failures.set("stop", new FakeBoxliteError("internal", "internal error: stop failed"));
    await rejectsWith(runtime.stop(created.id), "unavailable_runtime");
  });

  test("destroy that fails keeps the intent durable so it can be completed", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    h.fake.failures.set("remove", new FakeBoxliteError("internal", "internal error: busy"));
    await rejectsWith(runtime.destroy(created.id), "unavailable_runtime");
    const record = JSON.parse(readFileSync(join(h.stateDir, "sandboxes", `${created.id}.json`), "utf8"));
    expect(record.lifecycle).toBe("destroying");
    await rejectsWith(runtime.inspect(created.id), "not_found");
    await runtime.close();
    const restarted = await h.open();
    expect(restarted.reconciliation.removedGoneBoxes).toEqual([created.id]);
    expect(h.fake.boxes.size).toBe(0);
  });

  test("a successful remove cannot forget a process identity that survives into a retry", async () => {
    const h = make();
    const procRoot = join(h.root, "proc");
    mkdirSync(procRoot);
    mkdirSync(join(procRoot, String(process.pid)));
    writeFileSync(join(procRoot, String(process.pid), "stat"), readFileSync(`/proc/${process.pid}/stat`));
    const runtime = await h.open({ procRoot });
    const created = await runtime.create(spec());
    await runtime.start(created.id);
    const pid = 4_000_001;
    mkdirSync(join(procRoot, String(pid)));
    const fields = Array.from({ length: 20 }, () => "0");
    fields[0] = "S";
    fields[1] = "1";
    fields[11] = "0";
    fields[12] = "0";
    fields[19] = "123";
    writeFileSync(join(procRoot, String(pid), "stat"), `${pid} (boxlite-shim) ${fields.join(" ")}\n`);
    const box = h.fake.boxes.values().next().value;
    if (box === undefined) throw new Error("fake BoxLite box missing");
    box.pid = pid;

    await rejectsWith(runtime.destroy(created.id), "unavailable_runtime");
    expect(h.fake.boxes.size).toBe(0);
    const destroying = JSON.parse(readFileSync(join(h.stateDir, "sandboxes", `${created.id}.json`), "utf8"));
    expect(destroying.observedProcesses).toEqual([{ pid, startTicks: 123 }]);

    await rejectsWith(runtime.destroy(created.id), "unavailable_runtime");
    expect(existsSync(join(h.stateDir, "sandboxes", `${created.id}.json`))).toBe(true);

    rmSync(join(procRoot, String(pid)), { recursive: true, force: true });
    await runtime.destroy(created.id);
    expect(existsSync(join(h.stateDir, "sandboxes", `${created.id}.json`))).toBe(false);
  }, 30_000);

  test("operations on the same sandbox are serialised", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    const results = await Promise.all([runtime.start(created.id), runtime.start(created.id), runtime.stop(created.id), runtime.destroy(created.id)]);
    expect(results[0]?.state).toBe("running");
    expect(h.fake.boxes.size).toBe(0);
  });

  test("the lifetime limit stops a running sandbox and refuses to start it again", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec({ resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 1 } }));
    await runtime.start(created.id);
    await Bun.sleep(1400);
    expect((await runtime.inspect(created.id)).state).toBe("stopped");
    await rejectsWith(runtime.start(created.id), "timeout");
    await runtime.destroy(created.id);
  });

  test("a VM that died on its own is reported stopped, and exec says conflict", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    await runtime.start(created.id);
    h.fake.crash();
    expect((await runtime.inspect(created.id)).state).toBe("stopped");
    await rejectsWith(runtime.exec(created.id, ["true"], execOptions), "conflict");
  });

  test("list filters by purpose and owner", async () => {
    const h = make();
    const runtime = await h.open();
    const a = await runtime.create(spec());
    const b = await runtime.create(spec({ purpose: "build", owner: { projectId: "proj_2", deploymentId: "dep_7" } }));
    expect((await runtime.list()).map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect((await runtime.list({ purpose: "build" })).map((i) => i.id)).toEqual([b.id]);
    expect((await runtime.list({ owner: { projectId: "proj_1", deploymentId: "dep_1" } })).map((i) => i.id)).toEqual([a.id]);
  });

  test("close stops running sandboxes, releases the lock and refuses further use", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    await runtime.start(created.id);
    await runtime.close();
    await runtime.close();
    expect([...h.fake.boxes.values()][0]?.status).toBe("stopped");
    expect(h.fake.shutdowns.length).toBe(1);
    expect(h.fake.closes).toBe(1); // the SDK handle is released so BoxLite's own home lock is dropped
    await rejectsWith(runtime.inspect(created.id), "unavailable_runtime");
    expect(existsSync(join(h.stateDir, "runtime.lock"))).toBe(false);
  });
});

describe("exec", () => {
  async function running(h: Harness): Promise<{ id: string; runtime: Awaited<ReturnType<Harness["open"]>> }> {
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    return { id: created.id, runtime };
  }

  test("passes argv as structured data and returns bounded output", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    h.fake.execHandler = () => ({ stdout: ["hello ", "world"], stderr: ["warn"], exitCode: 3 });
    const result = await runtime.exec(id, ["sh", "-c", "echo $X; rm -rf /; `id`"], { ...execOptions, env: { X: "1" }, cwd: "/app" });
    expect(new TextDecoder().decode(result.stdout)).toBe("hello world");
    expect(new TextDecoder().decode(result.stderr)).toBe("warn");
    expect(result).toMatchObject({ exitCode: 3, outputTruncated: false });
    const call = [...h.fake.boxes.values()][0]!.execs[0]!;
    expect(call.argv).toEqual(["sh", "-c", "echo $X; rm -rf /; `id`"]);
    expect(call.env).toEqual([["X", "1"]]);
    expect(call.cwd).toBe("/app");
    expect(call.timeoutSecs).toBeGreaterThanOrEqual(2);
  });

  test("truncates at maxOutputBytes across both streams and says so", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    h.fake.execHandler = () => ({ stdout: ["a".repeat(30), "b".repeat(30)], stderr: ["c".repeat(30)] });
    const result = await runtime.exec(id, ["x"], { timeoutMs: 1000, maxOutputBytes: 50 });
    expect(result.stdout.length + result.stderr.length).toBe(50);
    expect(result.outputTruncated).toBe(true);
  });

  test("signal exits are reported as 128 + signal", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    h.fake.execHandler = () => ({ exitCode: -15 });
    expect((await runtime.exec(id, ["x"], execOptions)).exitCode).toBe(143);
  });

  test("a hanging command is killed at the timeout and reported as timeout", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    h.fake.execHandler = () => ({ hang: true });
    const started = Date.now();
    await rejectsWith(runtime.exec(id, ["sleep", "300"], { timeoutMs: 100, maxOutputBytes: 1024 }), "timeout");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("abort cancels and kills", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    h.fake.execHandler = () => ({ hang: true });
    const controller = new AbortController();
    const pending = runtime.exec(id, ["sleep", "300"], { ...execOptions, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await rejectsWith(pending, "cancelled");
    const already = new AbortController();
    already.abort();
    await rejectsWith(runtime.exec(id, ["x"], { ...execOptions, signal: already.signal }), "cancelled");
  });

  test("an abort that lands while the process is being started still cancels it", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    const controller = new AbortController();
    // The signal fires inside box.exec, after the adapter's own "already aborted" check and before its listener.
    h.fake.execHandler = () => {
      controller.abort();
      return { hang: true };
    };
    await rejectsWith(runtime.exec(id, ["sleep", "300"], { ...execOptions, signal: controller.signal }), "cancelled");
  });

  test("rejects malformed requests and never starts a stopped sandbox implicitly", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    const bad: Array<[readonly string[], Parameters<typeof runtime.exec>[2], string]> = [
      [[], execOptions, "argv"],
      [["a\0b"], execOptions, "argv"],
      [[""], execOptions, "argv"],
      [["x"], { ...execOptions, timeoutMs: 0 }, "timeoutMs"],
      [["x"], { ...execOptions, maxOutputBytes: LIMITS.maxExecOutputBytes + 1 }, "maxOutputBytes"],
      [["x"], { ...execOptions, env: { "BAD NAME": "1" } }, "env"],
      [["x"], { ...execOptions, env: { OK: "a\0" } }, "env"],
      [["x"], { ...execOptions, cwd: "relative" }, "cwd"],
      [["x"], { ...execOptions, cwd: "/a/../b" }, "cwd"],
    ];
    for (const [argv, options, field] of bad) {
      const error = await rejectsWith(runtime.exec(id, argv as never, options), "invalid_request");
      expect(error.detail).toMatchObject({ field });
    }
    await runtime.stop(id);
    await rejectsWith(runtime.exec(id, ["true"], execOptions), "conflict");
    expect([...h.fake.boxes.values()][0]?.status).toBe("stopped");
  });

  test("SDK failures are mapped", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    h.fake.failures.set("exec", new FakeBoxliteError("internal", "internal error: execution timed out"));
    await rejectsWith(runtime.exec(id, ["x"], execOptions), "timeout");
    h.fake.execHandler = () => ({ throws: new FakeBoxliteError("not_found", "not found: executable") });
    await rejectsWith(runtime.exec(id, ["x"], execOptions), "not_found");
  });
});

describe("copy", () => {
  async function running(h: Harness): Promise<{ id: string; runtime: Awaited<ReturnType<Harness["open"]>> }> {
    const runtime = await h.open();
    const created = await runtime.create(spec());
    await runtime.start(created.id);
    return { id: created.id, runtime };
  }

  test("copies a verified tarball in, via a private staged copy", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    const tar = join(h.root, "app.tgz");
    writeFileSync(tar, "tarball-bytes");
    const sha256 = createHash("sha256").update("tarball-bytes").digest("hex");
    await runtime.copyIn(id, { hostPath: tar, sandboxPath: "/app/app.tgz", maxBytes: 1024, expectedSha256: sha256 });
    expect([...h.fake.boxes.values()][0]?.guestFiles.get("/app/app.tgz")?.toString()).toBe("tarball-bytes");
    expect(readdirSync(join(h.stateDir, "staging"))).toEqual([]); // staging is always cleaned up
  });

  test("refuses a digest mismatch, an oversize file, a symlink, a directory and a missing file", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    const file = join(h.root, "a.bin");
    writeFileSync(file, "0123456789");
    const guest = [...h.fake.boxes.values()][0]!;
    const base = { sandboxPath: "/app/a.bin", maxBytes: 100 };
    const mismatch = await rejectsWith(runtime.copyIn(id, { ...base, hostPath: file, expectedSha256: "0".repeat(64) }), "invalid_request");
    expect(mismatch.detail).toMatchObject({ reason: "digest_mismatch" });
    expect(guest.guestFiles.size).toBe(0);
    expect((await rejectsWith(runtime.copyIn(id, { ...base, hostPath: file, maxBytes: 5 }), "invalid_request")).detail).toMatchObject({ reason: "size_limit" });
    symlinkSync(file, join(h.root, "link"));
    expect((await rejectsWith(runtime.copyIn(id, { ...base, hostPath: join(h.root, "link") }), "invalid_request")).detail).toMatchObject({ reason: "not_regular_file" });
    mkdirSync(join(h.root, "dir"));
    expect((await rejectsWith(runtime.copyIn(id, { ...base, hostPath: join(h.root, "dir") }), "invalid_request")).detail).toMatchObject({ reason: "not_regular_file" });
    await rejectsWith(runtime.copyIn(id, { ...base, hostPath: join(h.root, "missing") }), "not_found");
    expect((await rejectsWith(runtime.copyIn(id, { ...base, hostPath: file, expectedSha256: "XYZ" }), "invalid_request")).detail).toMatchObject({ field: "expectedSha256" });
    expect(guest.guestFiles.size).toBe(0);
    expect(readdirSync(join(h.stateDir, "staging"))).toEqual([]);
  });

  test("validates paths and limits", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    const file = join(h.root, "a.bin");
    writeFileSync(file, "x");
    const cases: Array<[Parameters<typeof runtime.copyIn>[1], string]> = [
      [{ hostPath: "relative", sandboxPath: "/a", maxBytes: 10 }, "hostPath"],
      [{ hostPath: file, sandboxPath: "relative", maxBytes: 10 }, "sandboxPath"],
      [{ hostPath: file, sandboxPath: "/a/../etc/passwd", maxBytes: 10 }, "sandboxPath"],
      [{ hostPath: file, sandboxPath: "/a\0b", maxBytes: 10 }, "sandboxPath"],
      [{ hostPath: file, sandboxPath: "/a", maxBytes: 0 }, "maxBytes"],
      [{ hostPath: file, sandboxPath: "/a", maxBytes: LIMITS.maxTransferBytes + 1 }, "maxBytes"],
    ];
    for (const [request, field] of cases) {
      expect((await rejectsWith(runtime.copyIn(id, request), "invalid_request")).detail).toMatchObject({ field });
    }
  });

  test("copies a regular file out, bounded, never overwriting, never as a link or directory", async () => {
    const h = make();
    const { id, runtime } = await running(h);
    const guest = [...h.fake.boxes.values()][0]!;
    guest.guestFiles.set("/out/result.txt", Buffer.from("built"));
    guest.guestFiles.set("/out/dir", "dir");
    const dest = join(h.root, "result.txt");
    await runtime.copyOut(id, { sandboxPath: "/out/result.txt", hostPath: dest, maxBytes: 100 });
    expect(readFileSync(dest, "utf8")).toBe("built");
    expect((await rejectsWith(runtime.copyOut(id, { sandboxPath: "/out/result.txt", hostPath: dest, maxBytes: 100 }), "invalid_request")).detail).toMatchObject({ reason: "already_exists" });
    expect((await rejectsWith(runtime.copyOut(id, { sandboxPath: "/out/result.txt", hostPath: join(h.root, "small"), maxBytes: 2 }), "invalid_request")).detail).toMatchObject({ reason: "size_limit" });
    expect(existsSync(join(h.root, "small"))).toBe(false);
    expect((await rejectsWith(runtime.copyOut(id, { sandboxPath: "/out/dir", hostPath: join(h.root, "d"), maxBytes: 100 }), "invalid_request")).detail).toMatchObject({ reason: "not_regular_file" });
    await rejectsWith(runtime.copyOut(id, { sandboxPath: "/out/missing", hostPath: join(h.root, "m"), maxBytes: 100 }), "not_found");
    expect(readdirSync(join(h.stateDir, "staging"))).toEqual([]);
  });
});

describe("ports and serve", () => {
  async function listener(onConnect: "hold" | "close"): Promise<number> {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          if (onConnect === "close") socket.end();
        },
        data() {},
      },
    });
    servers.push(server);
    return server.port;
  }

  test("exposePort returns a loopback endpoint for declared ports only", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await rejectsWith(runtime.exposePort(created.id, { port: 3000 }), "conflict"); // not running
    await runtime.start(created.id);
    const endpoint = await runtime.exposePort(created.id, { port: 3000 });
    expect(endpoint.host).toBe("127.0.0.1");
    expect((await runtime.inspect(created.id)).endpoints).toEqual([endpoint]);
    expect((await rejectsWith(runtime.exposePort(created.id, { port: 4000 }), "invalid_request")).detail).toMatchObject({ reason: "not_declared" });
    expect((await rejectsWith(runtime.exposePort(created.id, { port: 0 }), "invalid_request")).detail).toMatchObject({ reason: "invalid_argument" });
  });

  test("never hands out a non-loopback endpoint", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    h.fake.publishedHostIp = "0.0.0.0";
    await rejectsWith(runtime.exposePort(created.id, { port: 3000 }), "unavailable_runtime");
    expect((await runtime.inspect(created.id)).endpoints).toEqual([]);
    await rejectsWith(runtime.serve(created.id, { argv: ["x"], port: 3000, readyTimeoutMs: 1000 }), "unavailable_runtime");
  });

  test("serve starts a process, waits for the port to accept connections and returns the endpoint", async () => {
    const h = make();
    const port = await listener("hold");
    h.fake.nextHostPort = port;
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    h.fake.execHandler = () => ({ hang: true, stdout: ["listening on 3000\n"] });
    const request = { argv: ["bun", "server.ts"] as [string, ...string[]], port: 3000, readyTimeoutMs: 3000, env: { PORT: "3000" }, cwd: "/app" };
    const endpoint = await runtime.serve(created.id, request);
    expect(endpoint).toEqual({ host: "127.0.0.1", port });
    const call = [...h.fake.boxes.values()][0]!.execs[0]!;
    expect(call).toMatchObject({ argv: ["bun", "server.ts"], env: [["PORT", "3000"]], cwd: "/app", timeoutSecs: null });
    expect(runtime.serveLogs(created.id, 3000)?.stdout).toContain("listening on 3000");
    // Idempotent for the same request, a conflict for a different command on the same port.
    expect(await runtime.serve(created.id, request)).toEqual(endpoint);
    expect(h.fake.boxes.values().next().value?.execs.length).toBe(1);
    await rejectsWith(runtime.serve(created.id, { ...request, argv: ["other"] }), "conflict");
    await rejectsWith(runtime.serve(created.id, { ...request, port: 9999 }), "invalid_request");
  });

  test("serve fails with timeout when the port never accepts, and kills the process", async () => {
    const h = make();
    const port = await listener("close"); // accepts then resets, like an unbound guest port
    h.fake.nextHostPort = port;
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    h.fake.execHandler = () => ({ hang: true });
    await rejectsWith(runtime.serve(created.id, { argv: ["bun", "x"], port: 3000, readyTimeoutMs: 600 }), "timeout");
    expect(runtime.serveLogs(created.id, 3000)).toBeUndefined();
  });

  test("serve reports a crashed process as workload_exited with its exit code", async () => {
    const h = make();
    h.fake.nextHostPort = await listener("close");
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    h.fake.execHandler = () => ({ exitCode: 1, stderr: ["boom"] });
    const error = await rejectsWith(runtime.serve(created.id, { argv: ["bun", "x"], port: 3000, readyTimeoutMs: 3000 }), "workload_exited");
    expect(error.detail).toEqual({ code: "workload_exited", exitCode: 1 });
    expect(error.message).not.toContain("boom");
  });

  test("stopping a sandbox kills what it serves", async () => {
    const h = make();
    h.fake.nextHostPort = await listener("hold");
    const runtime = await h.open();
    const created = await runtime.create(spec({ ports: [3000] }));
    await runtime.start(created.id);
    h.fake.execHandler = () => ({ hang: true });
    await runtime.serve(created.id, { argv: ["bun", "x"], port: 3000, readyTimeoutMs: 3000 });
    await runtime.stop(created.id);
    expect(runtime.serveLogs(created.id, 3000)).toBeUndefined();
  });
});

describe("stats", () => {
  test("running sandboxes are measured from /proc, stopped ones report no memory or CPU", async () => {
    const h = make();
    const runtime = await h.open();
    const created = await runtime.create(spec());
    mkdirSync(join(h.homeDir, "boxes", [...h.fake.boxes.values()][0]!.id), { recursive: true });
    writeFileSync(join(h.homeDir, "boxes", [...h.fake.boxes.values()][0]!.id, "disk"), "x".repeat(8192));
    const stopped = await runtime.stats(created.id);
    expect(stopped).toMatchObject({ memoryUsedBytes: 0, cpuTimeNanos: 0 });
    expect(stopped.diskUsedBytes).toBeGreaterThanOrEqual(8192);
    expect(Number.isNaN(Date.parse(stopped.sampledAt))).toBe(false);
    await runtime.start(created.id);
    // The double's pid is not a real process, so a running measurement cannot be taken: typed failure.
    await rejectsWith(runtime.stats(created.id), "unavailable_runtime");
  });
});
