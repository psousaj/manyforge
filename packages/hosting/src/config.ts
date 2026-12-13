import { join } from "node:path";

/**
 * Operator budget of the hosting runtime (ADR 0012). The defaults are the owner's lean budget for the production
 * host: at most 2 instances and 512 MiB of guest memory in total (256 MiB each), 600 MiB of free host memory and
 * 3 GiB of free disk as floors.
 */
export type HostingConfig = {
  readonly maxInstances: number;
  readonly maxMemoryMiB: number;
  readonly instanceMemoryMiB: number;
  readonly instanceCpuCount: number;
  readonly instanceDiskMiB: number;
  readonly minAvailableMemoryMiB: number;
  readonly minFreeDiskBytes: number;
  readonly vmmOverheadMiB: number;
  /** Directory of persisted logs of crashed or failed instances: `<dataRoot>/runtime/logs`. */
  readonly logDir: string;
};

export const DEFAULT_MAX_INSTANCES = 2;
export const DEFAULT_MAX_MEMORY_MIB = 512;
export const INSTANCE_MEMORY_MIB = 256;
export const INSTANCE_CPU_COUNT = 1;
export const INSTANCE_DISK_MIB = 1024;
export const MIN_AVAILABLE_MEMORY_MIB = 600;
export const MIN_FREE_DISK_BYTES = 3 * 1024 * 1024 * 1024;
export const VMM_OVERHEAD_MIB = 128;

/** The operator's budget (this module) and the runtime's own settings (read by the server's configuration). */
export const HOSTING_ENV_NAMES = [
  "MANYFORGE_RUNTIME_MAX_INSTANCES",
  "MANYFORGE_RUNTIME_MAX_MEMORY_MIB",
  "MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB",
  "MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB",
] as const;

export class HostingConfigError extends Error {
  override readonly name = "HostingConfigError";
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid hosting configuration:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

/**
 * Reads the budget: `MANYFORGE_RUNTIME_MAX_INSTANCES` (default 2), `MANYFORGE_RUNTIME_MAX_MEMORY_MIB` (512),
 * `MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB` (600) and `MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB` (3072). Empty means unset.
 * Errors name the variable and never its value. The server's configuration wires this in (`artifact-hosting` mode).
 */
export function readHostingConfig(env: Readonly<Record<string, string | undefined>>, dataRoot: string): HostingConfig {
  const problems: string[] = [];
  const integer = (name: (typeof HOSTING_ENV_NAMES)[number], fallback: number, min: number, max: number): number => {
    const text = env[name];
    if (text === undefined || text === "") return fallback;
    if (!/^[0-9]{1,8}$/.test(text) || Number(text) < min || Number(text) > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return Number(text);
  };
  const maxInstances = integer("MANYFORGE_RUNTIME_MAX_INSTANCES", DEFAULT_MAX_INSTANCES, 1, 16);
  const maxMemoryMiB = integer("MANYFORGE_RUNTIME_MAX_MEMORY_MIB", DEFAULT_MAX_MEMORY_MIB, INSTANCE_MEMORY_MIB, 65_536);
  const minFreeMemoryMiB = integer("MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", MIN_AVAILABLE_MEMORY_MIB, 128, 65_536);
  const minFreeDiskMiB = integer("MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", MIN_FREE_DISK_BYTES / (1024 * 1024), 256, 10_000_000);
  if (problems.length > 0) throw new HostingConfigError(problems);
  return hostingConfig({
    maxInstances,
    maxMemoryMiB,
    minAvailableMemoryMiB: minFreeMemoryMiB,
    minFreeDiskBytes: minFreeDiskMiB * 1024 * 1024,
    logDir: join(dataRoot, "runtime", "logs"),
  });
}

export function hostingConfig(overrides: Partial<HostingConfig> & { readonly logDir: string }): HostingConfig {
  return Object.freeze({
    maxInstances: DEFAULT_MAX_INSTANCES,
    maxMemoryMiB: DEFAULT_MAX_MEMORY_MIB,
    instanceMemoryMiB: INSTANCE_MEMORY_MIB,
    instanceCpuCount: INSTANCE_CPU_COUNT,
    instanceDiskMiB: INSTANCE_DISK_MIB,
    minAvailableMemoryMiB: MIN_AVAILABLE_MEMORY_MIB,
    minFreeDiskBytes: MIN_FREE_DISK_BYTES,
    vmmOverheadMiB: VMM_OVERHEAD_MIB,
    ...overrides,
  });
}
