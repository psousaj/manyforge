import { join } from "node:path";
import { RUNTIME_MEMORY_CEILING_MIB, RUNTIME_MIN_MEMORY_MIB } from "@manyforge/artifacts";

/**
 * Operator budget of the hosting runtime (ADR 0012). Memory decides how many instances run: the guests' memory in total is
 * capped (`maxMemoryMiB`, 512 by default), each instance gets its own size (what its release declared within
 * `[instanceMinMemoryMiB, instanceMaxMemoryMiB]`, else `instanceMemoryMiB`), and there is no instance-count cap unless the
 * operator sets one. Floors: 600 MiB of free host memory left after a VM starts and 3 GiB of free disk.
 */
export type HostingConfig = {
  /** A cap on running instances; `undefined` (the default) means none: the memory total is the only bound. */
  readonly maxInstances: number | undefined;
  /** Sum of the running guests' memory, MiB. */
  readonly maxMemoryMiB: number;
  /** Guest memory of an instance whose release declares none, MiB. */
  readonly instanceMemoryMiB: number;
  /** Smallest guest memory an app may declare (and the supervisor will create), MiB. Never below {@link MIN_INSTANCE_MEMORY_MIB}. */
  readonly instanceMinMemoryMiB: number;
  /** Largest guest memory an app may declare (and the supervisor will create), MiB. */
  readonly instanceMaxMemoryMiB: number;
  readonly instanceCpuCount: number;
  readonly instanceDiskMiB: number;
  readonly minAvailableMemoryMiB: number;
  readonly minFreeDiskBytes: number;
  readonly vmmOverheadMiB: number;
  /** Directory of persisted logs of crashed or failed instances: `<dataRoot>/runtime/logs`. */
  readonly logDir: string;
};

/** Parse bound only for `MANYFORGE_RUNTIME_MAX_INSTANCES` (a sanity check, not a capacity decision: memory is the bound). */
export const MAX_INSTANCES_PARSE_LIMIT = 100_000;
export const DEFAULT_MAX_MEMORY_MIB = 512;
export const INSTANCE_MEMORY_MIB = 256;
/** Largest guest an app may declare unless the operator raises it (`MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB`). */
export const DEFAULT_INSTANCE_MAX_MEMORY_MIB = 512;
/**
 * The hard guest floor: kernel and guest agent plus headroom (see `RUNTIME_MIN_MEMORY_MIB` for the evidence). The operator's
 * minimum defaults to it and cannot go below it.
 */
export const MIN_INSTANCE_MEMORY_MIB = RUNTIME_MIN_MEMORY_MIB;
/** Largest value any per-instance memory variable accepts. */
export const MAX_INSTANCE_MEMORY_MIB = RUNTIME_MEMORY_CEILING_MIB;
export const INSTANCE_CPU_COUNT = 1;
export const INSTANCE_DISK_MIB = 1024;
export const MIN_AVAILABLE_MEMORY_MIB = 600;
export const MIN_FREE_DISK_BYTES = 3 * 1024 * 1024 * 1024;
export const VMM_OVERHEAD_MIB = 128;

/** The operator's budget (this module) and the runtime's own settings (read by the server's configuration). */
export const HOSTING_ENV_NAMES = [
  "MANYFORGE_RUNTIME_MAX_INSTANCES",
  "MANYFORGE_RUNTIME_MAX_MEMORY_MIB",
  "MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB",
  "MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB",
  "MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB",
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
 * Reads the budget: `MANYFORGE_RUNTIME_MAX_INSTANCES` (unset: no cap; when set, 1 to 100000), `MANYFORGE_RUNTIME_MAX_MEMORY_MIB`
 * (512, the sum of the running guests), `MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB` (256, the guest of an app that declares none),
 * `MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` (96, the guest floor, and not below it),
 * `MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB` (512), with min <= default <= max <= the total,
 * `MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB` (600) and `MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB` (3072). Empty means unset.
 * Errors name the variable and never its value. The server's configuration wires this in (`artifact-hosting` mode).
 */
export function readHostingConfig(env: Readonly<Record<string, string | undefined>>, dataRoot: string): HostingConfig {
  const problems: string[] = [];
  const read = (name: (typeof HOSTING_ENV_NAMES)[number], min: number, max: number): number | undefined => {
    const text = env[name];
    if (text === undefined || text === "") return undefined;
    if (!/^[0-9]{1,8}$/.test(text) || Number(text) < min || Number(text) > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return undefined;
    }
    return Number(text);
  };
  const integer = (name: (typeof HOSTING_ENV_NAMES)[number], fallback: number, min: number, max: number): number => read(name, min, max) ?? fallback;
  const maxInstances = read("MANYFORGE_RUNTIME_MAX_INSTANCES", 1, MAX_INSTANCES_PARSE_LIMIT);
  const maxMemoryMiB = integer("MANYFORGE_RUNTIME_MAX_MEMORY_MIB", DEFAULT_MAX_MEMORY_MIB, MIN_INSTANCE_MEMORY_MIB, 65_536);
  const instanceMinMemoryMiB = integer("MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB", MIN_INSTANCE_MEMORY_MIB, MIN_INSTANCE_MEMORY_MIB, MAX_INSTANCE_MEMORY_MIB);
  const instanceMemoryMiB = integer("MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB", INSTANCE_MEMORY_MIB, MIN_INSTANCE_MEMORY_MIB, MAX_INSTANCE_MEMORY_MIB);
  const instanceMaxMemoryMiB = integer("MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB", DEFAULT_INSTANCE_MAX_MEMORY_MIB, MIN_INSTANCE_MEMORY_MIB, MAX_INSTANCE_MEMORY_MIB);
  // Cross-checks only when every value parsed (an invalid one is already reported above); names, never values.
  if (problems.length === 0) {
    if (instanceMemoryMiB < instanceMinMemoryMiB) {
      problems.push("MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB");
    }
    if (instanceMaxMemoryMiB < instanceMemoryMiB) {
      problems.push("MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB");
    }
    if (instanceMaxMemoryMiB < instanceMinMemoryMiB) {
      problems.push("MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB");
    }
    // The total must be able to hold at least one instance of the smallest size and one of the default size, or nothing could ever start.
    if (maxMemoryMiB < instanceMinMemoryMiB) {
      problems.push("MANYFORGE_RUNTIME_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB");
    }
    if (maxMemoryMiB < instanceMemoryMiB) {
      problems.push("MANYFORGE_RUNTIME_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB");
    }
  }
  const minFreeMemoryMiB = integer("MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", MIN_AVAILABLE_MEMORY_MIB, 128, 65_536);
  const minFreeDiskMiB = integer("MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", MIN_FREE_DISK_BYTES / (1024 * 1024), 256, 10_000_000);
  if (problems.length > 0) throw new HostingConfigError(problems);
  return hostingConfig({
    maxInstances,
    maxMemoryMiB,
    instanceMemoryMiB,
    instanceMinMemoryMiB,
    instanceMaxMemoryMiB,
    minAvailableMemoryMiB: minFreeMemoryMiB,
    minFreeDiskBytes: minFreeDiskMiB * 1024 * 1024,
    logDir: join(dataRoot, "runtime", "logs"),
  });
}

/**
 * The guest memory (MiB) an instance gets: what its release declared, else the operator's default, always within the operator's
 * `[instanceMinMemoryMiB, instanceMaxMemoryMiB]`. The clamp matters when the operator changed the bounds after an artifact was
 * accepted: the VM is then created inside them. The value is a function of the release's descriptor and the configuration only,
 * so a restart, a recycle and a rollout candidate of the same release always get the same size.
 */
export function instanceMemoryFor(
  config: Pick<HostingConfig, "instanceMemoryMiB" | "instanceMinMemoryMiB" | "instanceMaxMemoryMiB">,
  declaredMemoryMiB: number | undefined,
): number {
  const wanted = declaredMemoryMiB ?? config.instanceMemoryMiB;
  return Math.max(config.instanceMinMemoryMiB, Math.min(wanted, config.instanceMaxMemoryMiB));
}

export function hostingConfig(overrides: Partial<HostingConfig> & { readonly logDir: string }): HostingConfig {
  return Object.freeze({
    maxInstances: undefined,
    maxMemoryMiB: DEFAULT_MAX_MEMORY_MIB,
    instanceMemoryMiB: INSTANCE_MEMORY_MIB,
    instanceMinMemoryMiB: MIN_INSTANCE_MEMORY_MIB,
    instanceMaxMemoryMiB: DEFAULT_INSTANCE_MAX_MEMORY_MIB,
    instanceCpuCount: INSTANCE_CPU_COUNT,
    instanceDiskMiB: INSTANCE_DISK_MIB,
    minAvailableMemoryMiB: MIN_AVAILABLE_MEMORY_MIB,
    minFreeDiskBytes: MIN_FREE_DISK_BYTES,
    vmmOverheadMiB: VMM_OVERHEAD_MIB,
    ...overrides,
  });
}
