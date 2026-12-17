import { existsSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SandboxOwner, SandboxPurpose } from "@manyforge/sandbox";
import {
  DEFAULT_PROC_ROOT,
  discoverBoxProcesses,
  inspectProcessIdentity,
  inspectProcessPid,
  terminateProcesses,
  type ProcessIdentity,
} from "./procfs";
import type { BoxliteBoxInfo, BoxliteRuntime } from "./sdk";
import {
  SANDBOX_ID,
  type SandboxRecord,
  type SandboxStateStore,
  type StartupCleanupObligations,
  type StartupCleanupOwner,
  type UninspectableProcessObligation,
} from "./state";

export type SandboxAuditAction =
  | "reap_process"
  | "remove_unowned_box"
  | "remove_gone_box"
  | "remove_orphan_record"
  | "remove_corrupt_record"
  | "stop_running_box"
  | "mark_stopped"
  | "remove_cgroup"
  | "remove_socket_dir"
  | "cleanup_failed";

/** Bounded, audit-friendly record of one reconciliation action. `subject` is an id or pid, never tenant data. */
export type SandboxAuditEvent = { readonly action: SandboxAuditAction; readonly subject: string };

export type ReconcileReport = {
  readonly reapedProcesses: readonly number[];
  readonly survivingProcesses: readonly number[];
  readonly removedUnownedBoxes: readonly string[];
  readonly removedGoneBoxes: readonly string[];
  readonly removedOrphanRecords: readonly string[];
  readonly removedCorruptRecords: readonly string[];
  readonly stoppedRunningBoxes: readonly string[];
  readonly markedStopped: readonly string[];
  readonly removedCgroups: readonly string[];
  readonly removedSocketDirs: readonly string[];
  readonly failures: readonly string[];
  readonly cleanupObligations: StartupCleanupObligations;
};

export type OwnerLiveness = (owner: SandboxOwner, purpose: SandboxPurpose) => boolean | Promise<boolean>;

const CGROUP_ROOT = "/sys/fs/cgroup";

/**
 * Kills VMM processes (`boxlite-shim` and `bwrap`) that still reference this BoxLite home. It runs while
 * the single-runtime lock is held and before the SDK is opened, so nothing legitimate can be running.
 * M0 F1: with the jailer on, a stopped-and-removed detached box leaves its VM running.
 */
export async function reapOrphanProcesses(options: {
  readonly homeDir: string;
  readonly procRoot?: string;
  readonly audit?: (event: SandboxAuditEvent) => void;
}): Promise<{
  readonly reaped: number[];
  readonly survivors: number[];
  readonly survivorIdentities: ProcessIdentity[];
  readonly uninspectableProcesses: UninspectableProcessObligation[];
  readonly unknown: boolean;
}> {
  const root = options.procRoot ?? DEFAULT_PROC_ROOT;
  const discovery = discoverBoxProcesses(options.homeDir, root);
  const orphans = discovery.processes;
  const survivors = orphans.length === 0 ? [] : await terminateProcesses(orphans, { graceMs: 1500, root });
  const survivorPids = new Set(survivors.map((survivor) => survivor.pid));
  const reaped = orphans.map((orphan) => orphan.pid).filter((pid) => !survivorPids.has(pid));
  for (const pid of reaped) options.audit?.({ action: "reap_process", subject: String(pid) });
  const unresolvedPids = discovery.kind === "uninspectable" ? discovery.unresolvedPids : [];
  return {
    reaped,
    survivors: [...new Set([...survivorPids, ...unresolvedPids])],
    survivorIdentities: survivors,
    uninspectableProcesses: unresolvedPids.map((pid) => ({ pid })),
    unknown: discovery.kind === "uninspectable" && unresolvedPids.length === 0,
  };
}

/** True only when every captured PID/start-time identity is now absent (or the PID was reused). */
export function startupSurvivorsGone(identities: readonly ProcessIdentity[], root = DEFAULT_PROC_ROOT): boolean {
  return identities.every((identity) => inspectProcessIdentity(identity, root) === "gone");
}

/** Per-box cgroup parents BoxLite creates with the jailer on (M0 F3: never removed by BoxLite). */
export function discoverBoxliteCgroupDirs(
  options: {
    readonly procRoot?: string;
    readonly cgroupRoot?: string;
    readonly uid?: number;
  } = {},
): string[] {
  const procRoot = options.procRoot ?? DEFAULT_PROC_ROOT;
  const cgroupRoot = options.cgroupRoot ?? CGROUP_ROOT;
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const candidates = new Set<string>();
  candidates.add(join(cgroupRoot, `user.slice/user-${uid}.slice/user@${uid}.service/boxlite`));
  try {
    const line = readFileSync(join(procRoot, "self/cgroup"), "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("0::"));
    let path = line ? line.slice(3).trim() : "";
    while (path && path !== "/") {
      candidates.add(join(cgroupRoot, path, "boxlite"));
      candidates.add(join(cgroupRoot, path, `user@${uid}.service`, "boxlite"));
      path = dirname(path);
    }
  } catch {
    // no cgroup v2 information: only the conventional location is checked
  }
  return [...candidates].filter((candidate) => existsSync(candidate));
}

/** `rmdir` (the only way to remove a cgroup) every empty per-box child that is not a live box. */
export function removeEmptyBoxCgroups(
  cgroupDirs: readonly string[],
  liveBoxIds: ReadonlySet<string>,
  audit?: (event: SandboxAuditEvent) => void,
  removeDirectory: (path: string) => void = rmdirSync,
): string[] {
  const removed: string[] = [];
  for (const dir of cgroupDirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!/^[A-Za-z0-9]{8,32}$/.test(name) || liveBoxIds.has(name)) continue;
      const path = join(dir, name);
      try {
        const procs = readFileSync(join(path, "cgroup.procs"), "utf8").trim();
        const hasChildren = readdirSync(path, { withFileTypes: true }).some((entry) => entry.isDirectory());
        if (procs !== "" || hasChildren) continue;
        removeDirectory(path);
        removed.push(path);
        audit?.({ action: "remove_cgroup", subject: name });
      } catch {
        // busy or already gone
      }
    }
  }
  return removed;
}

function removeSocketDirs(
  socketDirs: readonly string[],
  candidateBoxIds: ReadonlySet<string>,
  liveBoxIds: ReadonlySet<string>,
  audit?: (event: SandboxAuditEvent) => void,
): string[] {
  const removed: string[] = [];
  for (const dir of socketDirs) {
    for (const id of candidateBoxIds) {
      if (liveBoxIds.has(id) || !/^[A-Za-z0-9]{8,32}$/.test(id)) continue;
      const path = join(dir, id);
      try {
        statSync(path);
      } catch {
        continue;
      }
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
      audit?.({ action: "remove_socket_dir", subject: id });
    }
  }
  return removed;
}

export type ReconcileContext = {
  readonly runtime: BoxliteRuntime;
  readonly store: SandboxStateStore;
  readonly cgroupDirs: readonly string[];
  readonly socketDirs: readonly string[];
  readonly isOwnerLive: OwnerLiveness | undefined;
  readonly procRoot?: string;
  readonly audit: (event: SandboxAuditEvent) => void;
};

/**
 * Brings BoxLite's boxes and ManyForge's records back into agreement after a start or a crash:
 * boxes without a trustworthy record are removed, records whose box is gone are dropped, destroys that were
 * interrupted are completed, sandboxes whose owner is no longer wanted are destroyed, and anything left
 * running is stopped (no sandbox may survive a controller restart in `running`). Cleanup failures are
   * reported, not fatal. A destroying record with an observed process that survived the pre-SDK reaper remains durable.
   * Returns the surviving records.
 */
export async function reconcileState(
  context: ReconcileContext,
): Promise<{
  readonly report: Omit<ReconcileReport, "reapedProcesses" | "survivingProcesses">;
  readonly records: Map<string, SandboxRecord>;
}> {
  const { runtime, store, audit } = context;
  const removedUnownedBoxes: string[] = [];
  const removedGoneBoxes: string[] = [];
  const removedOrphanRecords: string[] = [];
  const removedCorruptRecords: string[] = [];
  const stoppedRunningBoxes: string[] = [];
  const markedStopped: string[] = [];
  const failures: string[] = [];
  const sdkBoxIds = new Set<string>();
  const processes = new Map<string, ProcessIdentity>();
  const uninspectableProcesses = new Map<string, UninspectableProcessObligation>();
  const attributedOwners = new Map<string, StartupCleanupOwner>();
  let unknown = false;
  const candidateBoxIds = new Set<string>();
  const liveBoxIds = new Set<string>();

  const fail = (subject: string): void => {
    failures.push(subject);
    audit({ action: "cleanup_failed", subject });
  };
  const attribute = (record: SandboxRecord): void => {
    const owner = { ...record.spec.owner, purpose: record.spec.purpose };
    attributedOwners.set(`${owner.projectId}:${owner.deploymentId}:${owner.purpose}`, owner);
  };
  const observeProcesses = (record: SandboxRecord): boolean => {
    let unresolved = false;
    for (const identity of record.observedProcesses ?? []) {
      if (inspectProcessIdentity(identity, context.procRoot) === "gone") continue;
      processes.set(`${identity.pid}:${identity.startTicks}`, identity);
      attribute(record);
      unresolved = true;
    }
    if (record.uninspectableProcess !== undefined) {
      const { pid, sdkBoxId } = record.uninspectableProcess;
      if (inspectProcessPid(pid, context.procRoot) === "gone") {
        delete record.uninspectableProcess;
      } else {
        uninspectableProcesses.set(`${pid}:${sdkBoxId ?? ""}`, record.uninspectableProcess);
        attribute(record);
        unresolved = true;
      }
    }
    return unresolved;
  };
  const removeBox = async (box: BoxliteBoxInfo, record?: SandboxRecord): Promise<boolean> => {
    candidateBoxIds.add(box.id);
    try {
      await runtime.remove(box.id, true);
      return true;
    } catch {
      if ((await runtime.getInfo(box.id).catch(() => box)) === null) return true;
      sdkBoxIds.add(box.id);
      if (record !== undefined) attribute(record);
      fail(box.id);
      return false;
    }
  };

  const { records, corrupt } = store.load();
  // Keep corrupt state files: they may be the only durable evidence of an SDK box and its process.
  unknown = corrupt.length > 0;
  for (const id of corrupt) audit({ action: "cleanup_failed", subject: id });

  const boxes = await runtime.listInfo();
  const survivingIds = new Set<string>();
  for (const box of boxes) {
    const name = box.name ?? "";
    const record = SANDBOX_ID.test(name) ? records.get(name) : undefined;
    if (!record || (record.boxId !== undefined && record.boxId !== box.id)) {
      if (await removeBox(box)) {
        removedUnownedBoxes.push(box.id);
        audit({ action: "remove_unowned_box", subject: box.id });
      } else liveBoxIds.add(box.id);
      continue;
    }
    if (record.lifecycle === "destroying") {
      const removed = await removeBox(box, record);
      const processSurvives = observeProcesses(record);
      if (removed && !processSurvives) {
        removedGoneBoxes.push(record.id);
        audit({ action: "remove_gone_box", subject: record.id });
        store.remove(record.id);
        records.delete(record.id);
      } else {
        fail(record.id);
        liveBoxIds.add(box.id);
      }
      continue;
    }
    if (record.boxId === undefined) {
      // BoxLite created the box but the crash came before the id was recorded: adopt it.
      record.boxId = box.id;
    }
    if (context.isOwnerLive && !(await context.isOwnerLive(record.spec.owner, record.spec.purpose))) {
      if (await removeBox(box, record)) {
        removedGoneBoxes.push(record.id);
        audit({ action: "remove_gone_box", subject: record.id });
        store.remove(record.id);
        records.delete(record.id);
      } else liveBoxIds.add(box.id);
      continue;
    }
    liveBoxIds.add(box.id);
    survivingIds.add(record.id);
    if (box.state.running) {
      try {
        const handle = await runtime.get(box.id);
        await handle?.stop();
        stoppedRunningBoxes.push(record.id);
        audit({ action: "stop_running_box", subject: record.id });
      } catch {
        // Keep a known-owner obligation scoped; the runtime record still reserves its capacity.
        sdkBoxIds.add(box.id);
        attribute(record);
        fail(box.id);
      }
    }
    const nextState = box.state.status === "configured" && record.state === "created" ? "created" : "stopped";
    if (record.state === "running") {
      markedStopped.push(record.id);
      audit({ action: "mark_stopped", subject: record.id });
    }
    record.state = nextState;
    store.save(record);
  }

  for (const record of [...records.values()]) {
    if (survivingIds.has(record.id)) continue;
    // No surviving box: creation never finished, the box is gone, or its removal failed (kept as a record).
    if (record.lifecycle === "destroying" &&
      observeProcesses(record)) {
      fail(record.id);
      continue;
    }
    if (failures.includes(record.boxId ?? "")) continue;
    store.remove(record.id);
    records.delete(record.id);
    if (record.lifecycle === "destroying") {
      removedGoneBoxes.push(record.id);
      audit({ action: "remove_gone_box", subject: record.id });
    } else {
      removedOrphanRecords.push(record.id);
      audit({ action: "remove_orphan_record", subject: record.id });
    }
  }

  const removedCgroups = removeEmptyBoxCgroups(context.cgroupDirs, liveBoxIds, audit);
  const removedSocketDirs = removeSocketDirs(context.socketDirs, candidateBoxIds, liveBoxIds, audit);

  return {
    report: {
      removedUnownedBoxes,
      removedGoneBoxes,
      removedOrphanRecords,
      removedCorruptRecords,
      stoppedRunningBoxes,
      markedStopped,
      removedCgroups,
      removedSocketDirs,
      failures,
      cleanupObligations: {
        sdkBoxIds: [...sdkBoxIds],
        processes: [...processes.values()],
        uninspectableProcesses: [...uninspectableProcesses.values()],
        attributedOwners: [...attributedOwners.values()],
        unknown,
      },
    },
    records,
  };
}
