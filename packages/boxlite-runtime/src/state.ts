import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join } from "node:path";
import { validateSandboxSpec, type SandboxCreateSpec, type SandboxOwner, type SandboxPurpose, type SandboxState } from "@manyforge/sandbox";
import type { ProcessIdentity } from "./procfs";

export const SANDBOX_ID = /^sbx_[0-9a-f]{32}$/;

export type SandboxLifecycle = "active" | "destroying";
export type UninspectableProcessObligation = { readonly pid: number; readonly sdkBoxId?: string };
export type StartupCleanupOwner = SandboxOwner & { readonly purpose: SandboxPurpose };

/**
 * ManyForge's own durable record of a sandbox, written next to (never inside) the BoxLite home. BoxLite
 * knows boxes; only this record says which of them ManyForge owns and what they were created for.
 * `destroying` is written before any destructive step so an interrupted destroy is completed at startup.
 */
export type SandboxRecord = {
  readonly version: 1;
  readonly id: string;
  /** Set once BoxLite has created the box; absent when a crash interrupted creation. */
  boxId: string | undefined;
  readonly spec: SandboxCreateSpec;
  state: SandboxState;
  lifecycle: SandboxLifecycle;
  /** Process identities observed before a destroy, retained until the adapter verifies every identity is gone. */
  observedProcesses?: Array<{ readonly pid: number; readonly startTicks: number }>;
  /** The SDK returned a process id but procfs could not establish its identity. */
  uninspectableProcess?: UninspectableProcessObligation;
  readonly createdAt: number;
  readonly deadlineAt: number;
};

export type LoadedState = {
  readonly records: Map<string, SandboxRecord>;
  /** Record files that could not be trusted; their boxes are treated as unowned. */
  readonly corrupt: readonly string[];
};

export type StartupCleanupObligations = {
  readonly sdkBoxIds: readonly string[];
  readonly processes: readonly ProcessIdentity[];
  /** Pids discovered or captured while identity inspection was unavailable. */
  readonly uninspectableProcesses?: readonly UninspectableProcessObligation[];
  /** Owners of all unresolved obligations when the corresponding sandbox record was trustworthy. */
  readonly attributedOwners?: readonly StartupCleanupOwner[];
  /** Fail closed when the durable obligation manifest itself cannot be trusted. */
  readonly unknown: boolean;
};

const EMPTY_CLEANUP_OBLIGATIONS: StartupCleanupObligations = {
  sdkBoxIds: [],
  processes: [],
  uninspectableProcesses: [],
  attributedOwners: [],
  unknown: false,
};

function isUninspectableProcessObligation(value: unknown): value is UninspectableProcessObligation {
  if (typeof value !== "object" || value === null) return false;
  const obligation = value as Partial<UninspectableProcessObligation>;
  return Number.isSafeInteger(obligation.pid) && obligation.pid! > 0 &&
    (obligation.sdkBoxId === undefined ||
      (typeof obligation.sdkBoxId === "string" && obligation.sdkBoxId.length > 0 && obligation.sdkBoxId.length <= 256));
}

function isStartupCleanupOwner(value: unknown): value is StartupCleanupOwner {
  if (typeof value !== "object" || value === null) return false;
  const owner = value as Partial<StartupCleanupOwner>;
  return typeof owner.projectId === "string" && owner.projectId.length > 0 && owner.projectId.length <= 128 &&
    typeof owner.deploymentId === "string" && owner.deploymentId.length > 0 && owner.deploymentId.length <= 128 &&
    (owner.purpose === "build" || owner.purpose === "runtime");
}

function isStartupCleanupObligations(value: unknown): value is StartupCleanupObligations {
  if (typeof value !== "object" || value === null) return false;
  const obligations = value as Partial<StartupCleanupObligations>;
  return Array.isArray(obligations.sdkBoxIds) &&
    obligations.sdkBoxIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256) &&
    Array.isArray(obligations.processes) &&
    obligations.processes.every((identity) =>
      typeof identity === "object" && identity !== null &&
      Number.isSafeInteger(identity.pid) && identity.pid > 0 &&
      Number.isSafeInteger(identity.startTicks) && identity.startTicks >= 0,
    ) &&
    (obligations.uninspectableProcesses === undefined ||
      (Array.isArray(obligations.uninspectableProcesses) && obligations.uninspectableProcesses.every(isUninspectableProcessObligation))) &&
    (obligations.attributedOwners === undefined ||
      (Array.isArray(obligations.attributedOwners) && obligations.attributedOwners.every(isStartupCleanupOwner))) &&
    typeof obligations.unknown === "boolean";
}

function isRecord(value: unknown): value is SandboxRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<SandboxRecord>;
  return (
    record.version === 1 &&
    typeof record.id === "string" &&
    SANDBOX_ID.test(record.id) &&
    (record.boxId === undefined || typeof record.boxId === "string") &&
    (record.state === "created" || record.state === "running" || record.state === "stopped") &&
    (record.lifecycle === "active" || record.lifecycle === "destroying") &&
    (record.observedProcesses === undefined ||
      (Array.isArray(record.observedProcesses) && record.observedProcesses.every((identity) =>
        typeof identity === "object" && identity !== null &&
        Number.isSafeInteger(identity.pid) && identity.pid > 0 &&
        Number.isSafeInteger(identity.startTicks) && identity.startTicks >= 0,
      ))) &&
    (record.uninspectableProcess === undefined || isUninspectableProcessObligation(record.uninspectableProcess)) &&
    typeof record.createdAt === "number" &&
    typeof record.deadlineAt === "number" &&
    typeof record.spec === "object" &&
    record.spec !== null &&
    validateSandboxSpec(record.spec).length === 0
  );
}

/** One JSON file per sandbox, replaced atomically (temp file, fsync, rename). */
export class SandboxStateStore {
  readonly directory: string;

  constructor(stateDir: string) {
    this.directory = join(stateDir, "sandboxes");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }

  load(): LoadedState {
    const records = new Map<string, SandboxRecord>();
    const corrupt: string[] = [];
    for (const entry of readdirSync(this.directory)) {
      if (entry.endsWith(".tmp")) {
        rmSync(join(this.directory, entry), { force: true });
        continue;
      }
      const match = /^(sbx_[0-9a-f]{32})\.json$/.exec(entry);
      if (!match) continue;
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.directory, entry), "utf8"));
        if (isRecord(parsed) && parsed.id === match[1]) {
          records.set(parsed.id, parsed);
          continue;
        }
      } catch {
        // fall through to corrupt
      }
      corrupt.push(match[1] as string);
    }
    return { records, corrupt };
  }

  save(record: SandboxRecord): void {
    const target = join(this.directory, `${record.id}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    const fd = openSync(temporary, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  }

  remove(id: string): void {
    rmSync(join(this.directory, `${id}.json`), { force: true });
  }
}

/** Durable, global startup cleanup work that may not have an active sandbox record or project owner. */
export class StartupCleanupStore {
  private readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, "startup-cleanup.json");
  }

  load(): StartupCleanupObligations {
    if (!existsSync(this.path)) return EMPTY_CLEANUP_OBLIGATIONS;
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (isStartupCleanupObligations(value)) return value;
    } catch {
      // The manifest cannot be trusted, so its unknown work remains a global block.
    }
    return { sdkBoxIds: [], processes: [], unknown: true };
  }

  save(obligations: StartupCleanupObligations): void {
    if (
      !obligations.unknown &&
      obligations.sdkBoxIds.length === 0 &&
      obligations.processes.length === 0 &&
      (obligations.uninspectableProcesses?.length ?? 0) === 0
    ) {
      rmSync(this.path, { force: true });
      return;
    }
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(obligations), { mode: 0o600 });
    const fd = openSync(temporary, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, this.path);
  }
}
