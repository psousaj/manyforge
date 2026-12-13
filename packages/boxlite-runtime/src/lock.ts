import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandboxError } from "@manyforge/sandbox";
import { DEFAULT_PROC_ROOT, readBootId, readSnapshot } from "./procfs";

type LockContent = {
  readonly pid: number;
  readonly startTicks: number;
  readonly bootId: string;
};

export type RuntimeLock = {
  readonly path: string;
  /** True when a previous holder's lock was found stale and taken over. */
  readonly tookOverStale: boolean;
  release(): void;
};

function readLock(path: string): LockContent | "corrupt" | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockContent>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.startTicks === "number" &&
      typeof parsed.bootId === "string"
    ) {
      return { pid: parsed.pid, startTicks: parsed.startTicks, bootId: parsed.bootId };
    }
  } catch {
    // fall through
  }
  return "corrupt";
}

function holderIsAlive(holder: LockContent, root: string): boolean {
  if (holder.bootId !== readBootId(root)) return false;
  const snapshot = readSnapshot(holder.pid, root);
  // Start time guards against pid reuse, including a new container whose init is pid 1 again.
  return snapshot !== undefined && snapshot.startTicks === holder.startTicks && snapshot.state !== "Z";
}

/**
 * Exclusive, crash-safe single-runtime lock for one BoxLite home. The holder is identified by pid, start
 * time and boot id, so a SIGKILLed controller (or a restarted container) leaves a lock that is recognised
 * as stale and taken over. BoxLite itself also refuses a second runtime on the same home; this lock fails
 * earlier with a typed `conflict` and guards the reconciliation that runs before the SDK is opened.
 */
export function acquireRuntimeLock(
  stateDir: string,
  options: { readonly procRoot?: string; readonly pid?: number } = {},
): RuntimeLock {
  const root = options.procRoot ?? DEFAULT_PROC_ROOT;
  const pid = options.pid ?? process.pid;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "runtime.lock");
  const self = readSnapshot(pid, root);
  if (!self) throw new SandboxError({ code: "unavailable_runtime" });
  const content: LockContent = { pid, startTicks: self.startTicks, bootId: readBootId(root) };
  const serialized = JSON.stringify(content);

  const tryCreate = (): boolean => {
    // link(2) of a fully written temporary file makes creation atomic and exclusive: no reader ever sees
    // a partially written lock.
    const temporary = `${path}.${pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, serialized, { mode: 0o600 });
    try {
      linkSync(temporary, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
  };

  let tookOverStale = false;
  if (!tryCreate()) {
    const holder = readLock(path);
    if (holder !== undefined && holder !== "corrupt" && holderIsAlive(holder, root)) {
      throw new SandboxError({ code: "conflict" });
    }
    // Stale (dead holder or unreadable): move it aside atomically so exactly one racer wins the retry.
    const aside = `${path}.stale.${pid}.${Date.now()}`;
    try {
      renameSync(path, aside);
    } catch {
      // another process already removed it
    }
    const moved = readLock(aside);
    if (moved !== undefined && moved !== "corrupt" && holderIsAlive(moved, root)) {
      // We moved a live holder's fresh lock: someone else won the race. Put it back if still free.
      try {
        linkSync(aside, path);
      } catch {
        // the winner's lock (or a newer one) is already in place
      }
      rmSync(aside, { force: true });
      throw new SandboxError({ code: "conflict" });
    }
    rmSync(aside, { force: true });
    if (!tryCreate()) throw new SandboxError({ code: "conflict" });
    tookOverStale = true;
  }

  let released = false;
  return {
    path,
    tookOverStale,
    release(): void {
      if (released) return;
      released = true;
      const current = readLock(path);
      if (current !== undefined && current !== "corrupt" && current.pid === pid && current.startTicks === content.startTicks) {
        rmSync(path, { force: true });
      }
    },
  };
}
