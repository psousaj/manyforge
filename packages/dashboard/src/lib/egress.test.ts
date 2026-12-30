import { expect, test } from "vitest";
import { ApiError } from "@/api";
import { egressUpdatedSchema, projectRuntimeSchema } from "@/api/schemas";
import { egressMessage, egressRouteMissing, egressView, egressWasSaved, outdatedPreviewDigests } from "@/lib/egress";
import { describeError } from "@/lib/errors";

const A = "a".repeat(64);
const B = "b".repeat(64);
const instance = (over: Record<string, unknown> = {}) => ({ id: "rin_1", kind: "production", digest: A, state: "ready", egress: "none", ...over });
const rollout = (state: string) => ({ rolloutId: "rol_1", kind: "recycle", state, targetDigest: A, failureReason: null, createdAt: "", updatedAt: "" });
/** Through the response schema, so the field really reaches the screen. */
function runtime(over: { egress?: unknown; dynamic?: boolean | null; instances?: unknown[]; last?: string } = {}) {
  const dynamic = over.dynamic === undefined ? true : over.dynamic;
  return projectRuntimeSchema.parse({
    ...("egress" in over ? { egress: over.egress } : { egress: "none" }),
    production: dynamic === null ? null : { digest: A, dynamic, state: "ready", instance: null },
    lastRollout: over.last ? rollout(over.last) : null,
    instances: over.instances ?? [],
  });
}

test("a live app with the saved policy", () => {
  expect(egressView(runtime({ instances: [instance()] }))).toEqual({
    saved: "none", production: "app", live: true, productionOutdated: false, previewOutdated: false, cleanupPending: false, rolloutRunning: false,
  });
});

test("nothing published and static-only projects have nothing live to replace", () => {
  expect(egressView(runtime({ dynamic: null }))).toMatchObject({ production: "none", live: false, productionOutdated: false });
  expect(egressView(runtime({ dynamic: false, egress: "public_internet" }))).toMatchObject({ production: "static", live: false, productionOutdated: false });
});

test("any production VM with the other policy counts, next to a new one that already has the saved one", () => {
  const instances = [instance({ id: "rin_2", state: "starting" }), instance({ egress: "public_internet" })];
  expect(egressView(runtime({ instances, last: "starting" }))).toMatchObject({ productionOutdated: true, previewOutdated: false, rolloutRunning: true });
  expect(egressView(runtime({ instances, last: "failed" }))).toMatchObject({ productionOutdated: true, rolloutRunning: false });
});

test("an instance without a VM yet is not outdated", () => {
  expect(egressView(runtime({ instances: [instance({ state: "starting", egress: undefined })] }))).toMatchObject({ productionOutdated: false, live: false });
});

test("outdated previews are separate from production, by digest", () => {
  const view = runtime({ instances: [instance(), instance({ id: "rin_2", kind: "preview", digest: B, egress: "public_internet" })] });
  expect(egressView(view)).toMatchObject({ productionOutdated: false, previewOutdated: true });
  expect([...outdatedPreviewDigests(view)]).toEqual([B]);
  expect(outdatedPreviewDigests(undefined).size).toBe(0);
});

test("a pending cleanup is read from the runtime, and is not a mismatch of the live app", () => {
  const view = projectRuntimeSchema.parse({ egress: "none", egressCleanupPending: true, production: null, lastRollout: null, instances: [instance()] });
  expect(egressView(view)).toMatchObject({ cleanupPending: true, productionOutdated: false });
  expect(egressMessage(egressUpdatedSchema.parse({ egress: "none", rollout: null, cleanupPending: true }))).toContain("ainda está sendo encerrada");
});

test("a server that cannot change it: no setting, an unknown one, or a running VM that does not say its policy", () => {
  expect(egressView(runtime({ egress: undefined }))).toBeNull();
  expect(egressView(runtime({ egress: "allowlist" }))).toBeNull();
  expect(egressView(runtime({ instances: [instance({ egress: undefined })] }))).toBeNull();
});

test("a failed rollout that kept the setting says so and why; other failures keep their usual label", () => {
  const failure = (code: string, status: number, details?: unknown) => new ApiError({ status, code, message: "server text", details });
  const kept = failure("health_check_failed", 409, { egressUpdated: true });
  expect(egressWasSaved(kept)).toBe(true);
  expect(describeError(kept).title).toBe("Escolha salva, mas não aplicada ao app no ar.");
  expect(describeError(kept).description).toMatch(/verificação de saúde.* health_check_failed \(HTTP 409\)$/);
  // The label of a server without dynamic hosting would be wrong here: it does run the app.
  expect(describeError(failure("runtime_unavailable", 503, { egressUpdated: true })).description).not.toContain("não executa apps");
  expect(egressWasSaved(failure("runtime_unavailable", 503))).toBe(false);
  expect(describeError(failure("runtime_unavailable", 503)).title).toContain("não executa apps");
});

test("only a missing route means an older server, not a missing project or artifact", () => {
  const notFound = (code: string) => new ApiError({ status: 404, code, message: "x" });
  expect(egressRouteMissing(notFound("not_found"))).toBe(true);
  expect(egressRouteMissing(notFound("project_not_found"))).toBe(false);
  expect(egressRouteMissing(notFound("artifact_not_found"))).toBe(false);
});

test("success messages tell saved, applied and still running apart", () => {
  const message = (egress: string, rolloutAnswer: unknown) => egressMessage(egressUpdatedSchema.parse({ egress, rollout: rolloutAnswer }));
  expect(message("public_internet", null)).toBe("Acesso à internet ligado");
  expect(message("none", { rolloutId: "rol_1", state: "completed" })).toBe("Acesso à internet desligado e aplicado ao app no ar");
  expect(message("none", { rolloutId: null, state: "queued" })).toBe("Escolha salva; aplicação em andamento");
});
