/**
 * `manyforge runtime prepare`: creates, starts and destroys one box per image of the runtime catalog, so the BoxLite
 * assets are extracted and every catalog image is pulled and prepared before the first preview needs it (a cold first
 * preview otherwise pays for the pull). It uses the same settings, preflight and adapter as the server, and therefore the
 * same runtime lock: run it where no manyforge uses the data volume (`docker compose run --rm`, or before the first
 * start). While a server holds the lock it fails closed saying so; it never takes the lock from a live process.
 *
 * Nothing tenant-related is involved: the boxes are named for `prepare`, use no network and are destroyed at once.
 */
import { RUNTIME_CATALOG } from "@manyforge/artifacts";
import { createRuntimeHooks } from "@manyforge/hosting";
import type { SandboxCreateSpec } from "@manyforge/sandbox";
import { ConfigError, readRuntimeConfig } from "./config";
import { openAdapter } from "./hosting-runtime";
import { PreflightError, prepareProcessDirectories, runtimePreflight, type PreflightOptions } from "./runtime-preflight";

export type PrepareResult = { readonly alias: string; readonly ms: number; readonly started: boolean };

type Adapter = Awaited<ReturnType<typeof openAdapter>>;

export async function prepareRuntime(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly log?: (line: string) => void; readonly preflight?: Partial<PreflightOptions>; readonly open?: (runtime: ReturnType<typeof readRuntimeConfig>) => Promise<Pick<Adapter, "create" | "start" | "destroy" | "close">> } = {},
): Promise<readonly PrepareResult[]> {
  const log = options.log ?? ((line: string) => console.error(line));
  const dataRoot = env.MANYFORGE_DATA_ROOT;
  if (dataRoot === undefined || dataRoot === "") throw new ConfigError(["MANYFORGE_DATA_ROOT is required"]);
  const runtime = readRuntimeConfig(env, dataRoot);
  runtimePreflight(runtime, { dataRoot, env, ...options.preflight });
  prepareProcessDirectories(dataRoot, env);
  const adapter = options.open !== undefined ? await options.open(runtime) : await openAdapter({ runtime, log }, createRuntimeHooks());
  const results: PrepareResult[] = [];
  try {
    let index = 0;
    for (const [alias, entry] of Object.entries(RUNTIME_CATALOG)) {
      const started = Date.now();
      const spec: SandboxCreateSpec = {
        purpose: "runtime",
        // identifiers allow letters, digits, `_` and `-` (an alias holds dots), so the alias is not used in the owner
        owner: { projectId: "prepare", deploymentId: `prepare_${index++}` },
        source: { kind: "image", reference: entry.image },
        resources: { cpuCount: runtime.hosting.instanceCpuCount, memoryMiB: runtime.hosting.instanceMemoryMiB, diskMiB: runtime.hosting.instanceDiskMiB, maxLifetimeSeconds: 600 },
        network: { mode: "none" },
        volumes: [],
      };
      const info = await adapter.create(spec);
      let booted = false;
      try {
        await adapter.start(info.id);
        booted = true;
      } finally {
        await adapter.destroy(info.id);
      }
      const result = { alias, ms: Date.now() - started, started: booted };
      results.push(result);
      log(`manyforge-runtime: prepared ${alias}: created, started and destroyed one box in ${result.ms} ms`);
    }
  } finally {
    await adapter.close();
  }
  return results;
}

export { PreflightError };
