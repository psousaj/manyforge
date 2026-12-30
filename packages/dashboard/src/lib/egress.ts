import { isApiError } from "@/api";
import type { EgressPolicy, EgressUpdated, ProjectRuntime } from "@/api/schemas";

/**
 * A project's internet access as the server reports it. The saved setting and the policy a running VM was created with are two
 * different things: they differ after a failed or unfinished rollout, and only the VM's one says what the app can reach now.
 */
export type EgressView = {
  /** The saved setting. */
  saved: EgressPolicy;
  /** What the project has in production: nothing, a static site (no VM, so no effect) or an app with a server. */
  production: "none" | "static" | "app";
  /** An app is running in production now: changing the setting replaces its VM. */
  live: boolean;
  /** A production VM still runs with the other policy. */
  productionOutdated: boolean;
  /** A preview VM still runs with the other policy; only restarting the preview changes that. */
  previewOutdated: boolean;
  /** A replaced VM with the previous policy may still be running: the server could not confirm its end and retries on its own. */
  cleanupPending: boolean;
  /** A rollout of the project has not ended yet. */
  rolloutRunning: boolean;
};

const ENDED = new Set(["completed", "failed"]);
const isPolicy = (value: unknown): value is EgressPolicy => value === "none" || value === "public_internet";

/** Whether an instance's VM was created with another policy than the saved one; `false` while it has no VM. */
const outdated = (runtime: ProjectRuntime, instance: ProjectRuntime["instances"][number]): boolean =>
  isPolicy(runtime.egress) && instance.egress !== undefined && instance.egress !== runtime.egress;

/**
 * `null` when this server cannot change the setting: it sends no known policy, or it runs an app without saying that VM's policy
 * (a server from before the setting could be changed; a ready instance always has a VM).
 */
export function egressView(runtime: ProjectRuntime): EgressView | null {
  if (!isPolicy(runtime.egress)) return null;
  if (runtime.instances.some((i) => i.state === "ready" && i.egress === undefined)) return null;
  return {
    saved: runtime.egress,
    production: runtime.production === null ? "none" : runtime.production.dynamic ? "app" : "static",
    live: runtime.production?.dynamic === true && runtime.instances.some((i) => i.kind === "production" && i.state === "ready"),
    productionOutdated: runtime.instances.some((i) => i.kind === "production" && outdated(runtime, i)),
    previewOutdated: runtime.instances.some((i) => i.kind === "preview" && outdated(runtime, i)),
    cleanupPending: runtime.egressCleanupPending,
    rolloutRunning: runtime.lastRollout !== null && !ENDED.has(runtime.lastRollout.state),
  };
}

/** Digests whose running preview VM has another policy than the saved one (an instance does not say which preview it serves). */
export function outdatedPreviewDigests(runtime: ProjectRuntime | undefined): ReadonlySet<string> {
  return new Set(runtime?.instances.filter((i) => i.kind === "preview" && outdated(runtime, i)).map((i) => i.digest));
}

/** The failed rollout kept the new setting: it is saved, and the running VM still has the previous policy. */
export const egressWasSaved = (error: unknown): boolean =>
  isApiError(error) && typeof error.details === "object" && error.details !== null && (error.details as { egressUpdated?: unknown }).egressUpdated === true;

/** The server has no such route (a version from before the setting could be changed), as opposed to a missing project. */
export const egressRouteMissing = (error: unknown): boolean => isApiError(error) && error.status === 404 && error.code === "not_found";

export function egressMessage(result: EgressUpdated): string {
  if (result.rollout && result.rollout.state !== "completed") return "Escolha salva; aplicação em andamento";
  const done = result.egress === "public_internet" ? "Acesso à internet ligado" : "Acesso à internet desligado";
  if (result.cleanupPending) return `${done}. Uma versão anterior ainda está sendo encerrada.`;
  return result.rollout ? `${done} e aplicado ao app no ar` : done;
}
