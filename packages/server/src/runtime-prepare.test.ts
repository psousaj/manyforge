import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_CATALOG } from "@manyforge/artifacts";
import type { HostProbe } from "@manyforge/hosting";
import { validateSandboxSpec } from "@manyforge/sandbox";
import { ConfigError } from "./config";
import { PreflightError } from "./runtime-preflight";
import { prepareRuntime } from "./runtime-prepare";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const probe: HostProbe = { memAvailableMiB: () => 4000, cgroupHeadroomMiB: () => undefined, freeDiskBytes: () => 50 * 1024 ** 3 };

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "manyforge-prepare-")));
  dirs.push(root);
  const env = {
    MANYFORGE_DATA_ROOT: root,
    MANYFORGE_RUNTIME_JAILER: "off",
    MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: "15.235.63.92",
    HOME: join(root, "home"),
    XDG_DATA_HOME: join(root, "home", ".local", "share"),
  };
  const calls: string[] = [];
  const specs: unknown[] = [];
  const adapter = (failStart = false) => ({
    create: async (spec: any) => {
      specs.push(spec);
      calls.push("create");
      return { id: "sbx_1" } as never;
    },
    start: async () => {
      calls.push("start");
      if (failStart) throw new Error("kvm exploded");
      return {} as never;
    },
    destroy: async () => void calls.push("destroy"),
    close: async () => void calls.push("close"),
  });
  return { root, env, calls, specs, adapter, preflight: { kvmPath: "/dev/null", probe, tmpDir: root } };
}

describe("manyforge runtime prepare", () => {
  test("creates, starts and destroys one box per catalog image, with no network, then closes the runtime", async () => {
    const t = await setup();
    const lines: string[] = [];
    const results = await prepareRuntime(t.env, { log: (l) => lines.push(l), preflight: t.preflight, open: async () => t.adapter() });
    const aliases = Object.keys(RUNTIME_CATALOG);
    expect(results.map((r) => r.alias)).toEqual(aliases);
    expect(t.calls).toEqual([...aliases.flatMap(() => ["create", "start", "destroy"]), "close"]);
    for (const spec of t.specs as any[]) {
      expect(spec).toMatchObject({ purpose: "runtime", network: { mode: "none" }, source: { kind: "image" }, owner: { projectId: "prepare" } });
      expect(validateSandboxSpec(spec)).toEqual([]); // the real adapter refuses anything the spec validator refuses
      expect(Object.values(RUNTIME_CATALOG).map((c) => c.image)).toContain(spec.source.reference);
    }
    expect(lines.join("\n")).toContain("prepared bun-1.4.5");
  });

  test("a box that does not start is still destroyed and the runtime is still closed; the failure propagates", async () => {
    const t = await setup();
    await expect(prepareRuntime(t.env, { log: () => undefined, preflight: t.preflight, open: async () => t.adapter(true) })).rejects.toThrow("kvm exploded");
    expect(t.calls).toEqual(["create", "start", "destroy", "close"]);
  });

  test("it needs the same settings as the server, and opens nothing when they or the host are wrong", async () => {
    const t = await setup();
    let opened = 0;
    const open = async () => (opened++, t.adapter());
    const { MANYFORGE_RUNTIME_JAILER: _j, ...noJailer } = t.env;
    await expect(prepareRuntime(noJailer, { open, preflight: t.preflight })).rejects.toBeInstanceOf(ConfigError);
    const { MANYFORGE_DATA_ROOT: _d, ...noRoot } = t.env;
    await expect(prepareRuntime(noRoot, { open, preflight: t.preflight })).rejects.toBeInstanceOf(ConfigError);
    await expect(prepareRuntime(t.env, { open, preflight: { ...t.preflight, kvmPath: join(t.root, "no-kvm") } })).rejects.toBeInstanceOf(PreflightError);
    expect(opened).toBe(0);
  });
});
