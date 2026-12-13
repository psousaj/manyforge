import { readFileSync, statfsSync } from "node:fs";

/** What the host can say about its own headroom. Real in production, a fake in tests. */
export interface HostProbe {
  /** `MemAvailable` of the host, MiB. */
  memAvailableMiB(): number;
  /** Free memory under this process's cgroup limit (MiB), or `undefined` when the cgroup has no memory limit. */
  cgroupHeadroomMiB(): number | undefined;
  /** Free bytes on the filesystem that holds the data directory. */
  freeDiskBytes(): number;
}

export function createHostProbe(options: { readonly dataDir: string; readonly procRoot?: string; readonly cgroupRoot?: string }): HostProbe {
  const proc = options.procRoot ?? "/proc";
  const cgroup = options.cgroupRoot ?? "/sys/fs/cgroup";
  const readNumber = (path: string): number | undefined => {
    try {
      const text = readFileSync(path, "utf8").trim();
      return /^[0-9]+$/.test(text) ? Number(text) : undefined; // "max" means no limit
    } catch {
      return undefined;
    }
  };
  return {
    memAvailableMiB() {
      const match = /^MemAvailable:\s+([0-9]+) kB$/m.exec(readFileSync(`${proc}/meminfo`, "utf8"));
      if (match === null) throw new Error("MemAvailable not found in meminfo");
      return Math.floor(Number(match[1]) / 1024);
    },
    cgroupHeadroomMiB() {
      const max = readNumber(`${cgroup}/memory.max`);
      const current = readNumber(`${cgroup}/memory.current`);
      if (max === undefined || current === undefined) return undefined;
      return Math.floor((max - current) / (1024 * 1024));
    },
    freeDiskBytes() {
      const info = statfsSync(options.dataDir);
      return Number(info.bavail) * Number(info.bsize);
    },
  };
}

export type AdmissionLimits = {
  readonly maxInstances: number;
  /** Total guest memory across live instances, MiB. */
  readonly maxMemoryMiB: number;
  /** Guest memory of one instance, MiB. */
  readonly instanceMemoryMiB: number;
  /** The host must have at least this much `MemAvailable` (MiB) before another VM starts. */
  readonly minAvailableMemoryMiB: number;
  readonly minFreeDiskBytes: number;
  /** VMM and shim memory beyond the guest's own, MiB, that a cgroup limit must also leave room for. */
  readonly vmmOverheadMiB: number;
};

export type AdmissionRefusal = "instances" | "memory" | "memory_floor" | "cgroup_headroom" | "disk_floor";

/** The host-level floors: memory, cgroup headroom and disk. (Instance counts are the supervisor's own bookkeeping.) */
export function checkFloors(probe: HostProbe, limits: AdmissionLimits): AdmissionRefusal | undefined {
  if (probe.memAvailableMiB() < limits.minAvailableMemoryMiB) return "memory_floor";
  const headroom = probe.cgroupHeadroomMiB();
  if (headroom !== undefined && headroom < limits.instanceMemoryMiB + limits.vmmOverheadMiB) return "cgroup_headroom";
  if (probe.freeDiskBytes() < limits.minFreeDiskBytes) return "disk_floor";
  return undefined;
}
