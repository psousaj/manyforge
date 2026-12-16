import { expect } from "bun:test";
import type { RolloutOutcome } from "./types";
import type { Harness } from "./testing/harness";

/** Lets all background work (provisioning, restarts) finish in fake time. */
export const settle = (h: Harness) => h.clock.until(h.supervisor.idle());

export async function startPreview(h: Harness, projectId: string, digest: string, ttlMs?: number, slug?: string) {
  const { previewId, expiresAt } = h.approve(projectId, digest, ttlMs, slug);
  const accepted = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
  await settle(h);
  const generationId = h.previews.resolve(previewId)?.generationId;
  const instance = generationId === undefined
    ? undefined
    : h.instances.list(projectId, { kind: "preview", limit: 100 })
        .find((item) => item.previewGenerationId === generationId);
  const outcome = accepted.ok && accepted.state === "starting"
    ? { ...accepted, ...(instance !== undefined ? { instanceId: instance.id } : {}) }
    : accepted;
  return { previewId, expiresAt, outcome };
}

/** A project with a dynamic artifact that is already live in production (published through the supervisor). */
export async function liveProduction(h: Harness, marker = "v1", descriptor?: Parameters<Harness["dynamicArtifact"]>[2]) {
  const projectId = h.project();
  const digest = await h.dynamicArtifact(projectId, marker, descriptor);
  h.approve(projectId, digest);
  const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
  expect(outcome).toMatchObject({ ok: true });
  await settle(h);
  return { projectId, digest };
}

export const route = (h: Harness, projectId: string) => h.supervisor.routeFor({ kind: "site", projectId });

export async function published(h: Harness, projectId: string, marker: string, descriptor?: Parameters<Harness["dynamicArtifact"]>[2]) {
  const digest = await h.dynamicArtifact(projectId, marker, descriptor);
  h.approve(projectId, digest);
  return digest;
}

/**
 * Polls `routeFor` every `stepMs` of fake time while `promise` is pending, releasing each lease, and returns what it
 * saw. The zero-failure assertions of the rollout tests are built on it.
 */
export async function watchRoute<T>(h: Harness, projectId: string, promise: Promise<T>, stepMs = 100) {
  const seen: Array<{ ok: boolean; digest?: string; reason?: string; at: number }> = [];
  let done = false;
  const result = promise.finally(() => {
    done = true;
  });
  result.catch(() => undefined);
  const sample = () => {
    const r = route(h, projectId);
    seen.push(r.ok ? { ok: true, digest: r.liveDigest, at: h.clock.now() } : { ok: false, reason: r.reason, at: h.clock.now() });
    if (r.ok) r.release();
  };
  for (let waited = 0; !done && waited < 10 * 60 * 1000; waited += stepMs) {
    sample();
    await h.clock.advance(stepMs);
  }
  sample();
  return { value: await result, seen };
}

export const isOk = (outcome: RolloutOutcome): outcome is Extract<RolloutOutcome, { ok: true }> => outcome.ok;
