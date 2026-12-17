import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join } from "node:path";
import { validateSandboxSpec, type SandboxCreateSpec, type SandboxState } from "@manyforge/sandbox";

export const SANDBOX_ID = /^sbx_[0-9a-f]{32}$/;

export type SandboxLifecycle = "active" | "destroying";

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
  readonly createdAt: number;
  readonly deadlineAt: number;
};

export type LoadedState = {
  readonly records: Map<string, SandboxRecord>;
  /** Record files that could not be trusted; their boxes are treated as unowned. */
  readonly corrupt: readonly string[];
};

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
