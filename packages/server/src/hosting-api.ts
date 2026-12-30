/**
 * The management API's side of dynamic hosting (ADR 0012, issue #14 block 6): what it needs of the supervisor and its
 * stores, and the pure mappings from supervisor outcomes to fixed API errors and views.
 *
 * Trust notes:
 * - Messages and `details` are fixed codes and ids the server made (rollout ids, instance ids, env variable NAMES the
 *   project's own descriptor requires); nothing a request or a tenant wrote is echoed back, except log lines, which are
 *   tenant output (already redacted of the project's env values) and are labelled as untrusted in the response.
 * - The supervisor is the only thing that starts, stops or routes an instance. This module never touches a sandbox.
 */
import type { RuntimeDescriptorLimits } from "@manyforge/artifacts";
import type { AdmissionRefusal, HostProbe, LogLine, RolloutFailure, Supervisor } from "@manyforge/hosting";
import { isPreviewId, type ProjectRuntimeStore, type RolloutRecord, type RolloutStore } from "@manyforge/storage";
import { ApiError } from "./errors";

/** How long publish, rollback and env apply wait for a rollout before answering `202`. */
export const DEFAULT_ROLLOUT_WAIT_MS = 45_000;
/** The most a `GET .../logs` answers with, counting each line's text plus a small per-line overhead. */
export const LOG_RESPONSE_MAX_BYTES = 64 * 1024;
export const LOG_TAIL_DEFAULT = 200;
export const LOG_TAIL_MAX = 1000;
const LOG_LINE_OVERHEAD_BYTES = 48;

export type HostingBackend = {
  readonly supervisor: Pick<
    Supervisor,
    | "previewCreated"
    | "previewDeleted"
    | "restartPreview"
    | "publish"
    | "rollback"
    | "applyEnv"
    | "setEgress"
    | "applyEgress"
    | "egressCleanupPending"
    | "egressCleanupPendingProjects"
    | "routeFor"
    | "stateOf"
    | "logs"
    | "status"
    | "retireProject"
  >;
  readonly rollouts: Pick<RolloutStore, "get" | "unfinishedFor" | "list" | "events">;
  readonly projectRuntime: Pick<ProjectRuntimeStore, "egress">;
  /** Host headroom for the admin runtime view. */
  readonly host: HostProbe;
  /**
   * The operator's per-instance memory bounds a descriptor's `memoryMiB` is validated against at upload
   * (`MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` and `..._MAX_MEMORY_MIB`). Absent: only the structural bounds apply.
   */
  readonly descriptorLimits?: RuntimeDescriptorLimits;
  /** Overrides {@link DEFAULT_ROLLOUT_WAIT_MS}; for tests. */
  readonly rolloutWaitMs?: number;
  /** The gateway's request body cap in bytes (`MANYFORGE_RUNTIME_MAX_REQUEST_BYTES`); the composition root passes it on. */
  readonly maxRequestBytes?: number;
};

const iso = (ms: number) => new Date(ms).toISOString();

/** What an agent reads of an instance serving a preview. */
export type PreviewInstanceState = "static" | "starting" | "ready" | "restarting" | "failed" | "paused" | "unavailable" | "unknown";

/** The state of a preview's instance, from what the gateway would answer right now. A held lease is released at once. */
export function previewInstanceState(hosting: HostingBackend | undefined, previewId: string): PreviewInstanceState {
  if (hosting === undefined) return "static";
  // `stateOf` takes no lease and does not refresh the instance's `lastUsed`: polling a status must not keep a preview "in use".
  const state = hosting.supervisor.stateOf({ kind: "preview", previewId });
  if (state === "ready") return "ready";
  switch (state) {
    case "not_dynamic":
      return "static";
    case "unknown":
      return "unknown";
    default:
      return state;
  }
}

export type RolloutView = {
  rolloutId: string;
  kind: RolloutRecord["kind"];
  state: RolloutRecord["status"];
  fromDigest: string | null;
  targetDigest: string;
  envRevision: number;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  events: { at: string; event: string; detail: string | null }[];
};

export function rolloutView(hosting: HostingBackend, record: RolloutRecord): RolloutView {
  return {
    rolloutId: record.id,
    kind: record.kind,
    state: record.status,
    fromDigest: record.fromDigest,
    targetDigest: record.targetDigest,
    envRevision: record.envRevision,
    failureReason: record.failureReason,
    createdAt: iso(record.createdAt),
    updatedAt: iso(record.updatedAt),
    events: hosting.rollouts.events(record.id).map((event) => ({ at: iso(event.at), event: event.event, detail: event.detail })),
  };
}

/** One group's share of the server's runtime: its projects, how many instances hold a guest VM and those guests' memory in total. */
export type GroupUsage = { readonly group: string; readonly projectIds: readonly string[]; readonly instances: number; readonly memoryMiB: number };

/**
 * Sums the running instances of every group. A group lists every one of its projects (a static-only project has no instance and counts
 * as zero), and each instance contributes its own guest memory, not a shared default. Ungrouped projects are not summarised. Groups are
 * sorted by name and each group's projects by id, so the answer is stable.
 */
export function groupUsage(
  grouped: readonly { readonly projectId: string; readonly group: string }[],
  instances: readonly { readonly projectId: string; readonly memoryMiB: number }[],
): GroupUsage[] {
  const byProject = new Map(grouped.map((entry) => [entry.projectId, entry.group]));
  const groups = new Map<string, { projectIds: string[]; instances: number; memoryMiB: number }>();
  for (const { projectId, group } of grouped) {
    const entry = groups.get(group) ?? { projectIds: [], instances: 0, memoryMiB: 0 };
    entry.projectIds.push(projectId);
    groups.set(group, entry);
  }
  for (const instance of instances) {
    const group = byProject.get(instance.projectId);
    const entry = group === undefined ? undefined : groups.get(group);
    if (entry === undefined) continue;
    entry.instances += 1;
    entry.memoryMiB += instance.memoryMiB;
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([group, entry]) => ({ group, projectIds: [...entry.projectIds].sort(), instances: entry.instances, memoryMiB: entry.memoryMiB }));
}

const retryAfter = (seconds: number) => ({ "Retry-After": String(seconds) });

/** `runtime_capacity` details: the refusal reason is a fixed code (`instances`, `memory`, `memory_floor`, ...). */
export function capacityError(refusal: AdmissionRefusal, extra: Record<string, unknown> = {}): ApiError {
  return new ApiError(503, "runtime_capacity", "there is no room to start another instance right now; retry later", {
    details: { reason: refusal, ...extra },
    headers: retryAfter(30),
  });
}

export const tooManyPreviews = (retryAfterSeconds: number) =>
  new ApiError(429, "too_many_previews", "too many previews were started for this project recently; retry later", {
    details: { retryAfterSeconds },
    headers: retryAfter(retryAfterSeconds),
  });

export const runtimeUnavailable = () =>
  new ApiError(503, "runtime_unavailable", "dynamic hosting is not available on this server", { headers: retryAfter(30) });

export function envIncomplete(missing: readonly string[], extra: Record<string, unknown> = {}): ApiError {
  return new ApiError(409, "env_incomplete", "the environment lacks variables the artifact requires; set them first", {
    details: { missing: [...missing], ...extra },
  });
}

/**
 * Maps a failed rollout to its API error. `release` failures are the release store's own and are mapped by the caller
 * (it owns `releaseError`), so they come back as `undefined` here.
 */
export function rolloutFailure(failure: RolloutFailure, extra: Record<string, unknown> = {}): ApiError | undefined {
  switch (failure.reason) {
    case "release":
      return undefined;
    case "env_incomplete":
      return envIncomplete(failure.missing, extra);
    case "runtime_capacity":
      return capacityError(failure.refusal, { ...(failure.rolloutId !== undefined ? { rolloutId: failure.rolloutId } : {}), ...extra });
    case "artifact_not_found":
      return new ApiError(404, "artifact_not_found", "no such artifact in this project");
    case "rollout_in_progress":
      return new ApiError(409, "rollout_in_progress", "another rollout of this project is still running; read it with get_rollout and retry after it ends", {
        details: extra,
        headers: retryAfter(5),
      });
    case "unknown_runtime":
    case "closed":
      return runtimeUnavailable();
    case "no_production":
      return new ApiError(409, "no_production", "this project has no dynamic production release to apply to");
    case "database_reset_failed":
      return new ApiError(
        503,
        "app_database_reset_failed",
        "the project's database could not be emptied for its first release, so nothing went live; publish again to retry",
        { details: { rolloutId: failure.rolloutId, ...extra }, headers: retryAfter(5) },
      );
    case "health_gate_failed":
    case "provision_failed":
      return new ApiError(
        409,
        "health_check_failed",
        "the new release did not become healthy, so the live release is unchanged; read the instance logs (GET /v1/projects/{id}/logs) and the rollout to see why",
        { details: { rolloutId: failure.rolloutId, reason: failure.reason, ...extra } },
      );
  }
}

export type RolloutRace =
  | { readonly done: true; readonly outcome: Awaited<ReturnType<Supervisor["publish"]>> }
  | { readonly done: false; readonly rolloutId: string | null; readonly state: RolloutRecord["status"] | "queued" };

/**
 * Waits for a supervisor operation for at most `waitMs`. When it is still running, the answer names the project's
 * unfinished rollout (`null` while the call is still queued behind another one of the same project) and the
 * operation keeps running: its late outcome must not become an unhandled rejection.
 */
export async function raceRollout(
  hosting: HostingBackend,
  projectId: string,
  operation: Promise<Awaited<ReturnType<Supervisor["publish"]>>>,
  onLateError: (error: unknown) => void,
): Promise<RolloutRace> {
  const waitMs = hosting.rolloutWaitMs ?? DEFAULT_ROLLOUT_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs);
  });
  operation.catch(onLateError);
  try {
    const winner = await Promise.race([operation.then((outcome) => ({ outcome })), timeout]);
    if (winner !== "timeout") return { done: true, outcome: winner.outcome };
  } finally {
    clearTimeout(timer);
  }
  const unfinished = hosting.rollouts.unfinishedFor(projectId);
  return { done: false, rolloutId: unfinished?.id ?? null, state: unfinished?.status ?? "queued" };
}

export type LogTargetParam = { readonly kind: "production" } | { readonly kind: "preview"; readonly previewId: string };

const LOG_TARGET_PREVIEW = /^preview:(.+)$/;

/** `target=production` or `target=preview:<preview id>` (a legacy id, a short id or a slug). Anything else is a 400. */
export function parseLogTarget(raw: string | null): LogTargetParam {
  if (raw === null || raw === "production") return { kind: "production" };
  const match = LOG_TARGET_PREVIEW.exec(raw);
  if (match?.[1] === undefined || !isPreviewId(match[1])) {
    throw new ApiError(400, "invalid_request", "target must be production or preview:<preview id>");
  }
  return { kind: "preview", previewId: match[1] };
}

/** The newest lines that fit {@link LOG_RESPONSE_MAX_BYTES}; `truncated` says older lines were left out. */
export function boundLogLines(lines: readonly LogLine[]): { lines: LogLine[]; truncated: boolean } {
  const kept: LogLine[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as LogLine;
    const cost = Buffer.byteLength(line.text, "utf8") + LOG_LINE_OVERHEAD_BYTES;
    if (bytes + cost > LOG_RESPONSE_MAX_BYTES) {
      // One very long line must not leave the answer empty: keep its tail, cut on a character boundary.
      if (kept.length === 0) {
        const room = LOG_RESPONSE_MAX_BYTES - LOG_LINE_OVERHEAD_BYTES;
        const cut = Buffer.from(line.text, "utf8").subarray(-room).toString("utf8").replace(/^�+/, "");
        kept.push({ ...line, text: cut });
      }
      return { lines: kept.reverse(), truncated: true };
    }
    bytes += cost;
    kept.push(line);
  }
  return { lines: kept.reverse(), truncated: false };
}

export const logLineView = (line: LogLine) => ({ at: iso(line.at), stream: line.stream, text: line.text });
