/**
 * Deployment preparation lifecycle (docs/deployment-lifecycle.md):
 * received -> validating -> queued -> building (source only) -> ready -> preview_available.
 * `failed` and `cancelled` are terminal and only reachable while preparing.
 * The production pointer is a separate concern and is not modelled here.
 */

export type DeploymentInputKind = "source" | "artifact";

export type PreparationStage = "received" | "validating" | "queued" | "building";

export type DeploymentStatus =
  | PreparationStage
  | "ready"
  | "preview_available"
  | "failed"
  | "cancelled";

export type DeploymentEvent =
  | { readonly type: "validation_started"; readonly at: string }
  | { readonly type: "validation_passed"; readonly at: string }
  | { readonly type: "build_started"; readonly at: string }
  | { readonly type: "build_succeeded"; readonly at: string }
  | { readonly type: "artifact_accepted"; readonly at: string }
  | { readonly type: "preview_available"; readonly at: string }
  | { readonly type: "failed"; readonly at: string; readonly reason: string }
  | { readonly type: "cancelled"; readonly at: string };

export type DeploymentEventType = DeploymentEvent["type"];

export type DeploymentTransition = {
  readonly from: DeploymentStatus;
  readonly to: DeploymentStatus;
  readonly event: DeploymentEventType;
  readonly at: string;
};

type DeploymentBase = {
  readonly id: string;
  readonly kind: DeploymentInputKind;
  readonly history: readonly DeploymentTransition[];
};

export type DeploymentPreparation =
  | (DeploymentBase & { readonly status: PreparationStage | "ready" | "preview_available" })
  | (DeploymentBase & {
      readonly status: "failed";
      readonly during: PreparationStage;
      readonly reason: string;
    })
  | (DeploymentBase & {
      readonly status: "cancelled";
      readonly during: PreparationStage;
    });

export type TransitionErrorCode =
  | "out_of_order"
  | "build_required"
  | "build_not_applicable"
  | "terminal"
  | "preparation_complete";

export type TransitionError = {
  readonly code: TransitionErrorCode;
  readonly status: DeploymentStatus;
  readonly event: DeploymentEventType;
};

export type TransitionResult =
  | { readonly ok: true; readonly deployment: DeploymentPreparation }
  | { readonly ok: false; readonly error: TransitionError };

export function receiveDeployment(input: {
  readonly id: string;
  readonly kind: DeploymentInputKind;
}): DeploymentPreparation {
  return Object.freeze({
    id: input.id,
    kind: input.kind,
    status: "received",
    history: Object.freeze([]),
  });
}

function isPreparationStage(status: DeploymentStatus): status is PreparationStage {
  return (
    status === "received" ||
    status === "validating" ||
    status === "queued" ||
    status === "building"
  );
}

function reject(
  code: TransitionErrorCode,
  deployment: DeploymentPreparation,
  event: DeploymentEvent,
): TransitionResult {
  return {
    ok: false,
    error: { code, status: deployment.status, event: event.type },
  };
}

function advance(
  deployment: DeploymentPreparation,
  event: DeploymentEvent,
  to: "validating" | "queued" | "building" | "ready" | "preview_available",
): TransitionResult {
  const entry: DeploymentTransition = Object.freeze({
    from: deployment.status,
    to,
    event: event.type,
    at: event.at,
  });
  return {
    ok: true,
    deployment: Object.freeze({
      id: deployment.id,
      kind: deployment.kind,
      status: to,
      history: Object.freeze([...deployment.history, entry]),
    }),
  };
}

function terminate(
  deployment: DeploymentPreparation,
  event: Extract<DeploymentEvent, { type: "failed" | "cancelled" }>,
  during: PreparationStage,
): TransitionResult {
  const entry: DeploymentTransition = Object.freeze({
    from: deployment.status,
    to: event.type,
    event: event.type,
    at: event.at,
  });
  const base = {
    id: deployment.id,
    kind: deployment.kind,
    history: Object.freeze([...deployment.history, entry]),
    during,
  };
  return {
    ok: true,
    deployment: Object.freeze(
      event.type === "failed"
        ? { ...base, status: "failed" as const, reason: event.reason }
        : { ...base, status: "cancelled" as const },
    ),
  };
}

export function transitionDeployment(
  deployment: DeploymentPreparation,
  event: DeploymentEvent,
): TransitionResult {
  const { status } = deployment;

  if (status === "failed" || status === "cancelled") {
    return reject("terminal", deployment, event);
  }

  if (event.type === "failed" || event.type === "cancelled") {
    return isPreparationStage(status)
      ? terminate(deployment, event, status)
      : reject("preparation_complete", deployment, event);
  }

  switch (event.type) {
    case "validation_started":
      return status === "received"
        ? advance(deployment, event, "validating")
        : reject("out_of_order", deployment, event);
    case "validation_passed":
      return status === "validating"
        ? advance(deployment, event, "queued")
        : reject("out_of_order", deployment, event);
    case "build_started":
      if (status !== "queued") return reject("out_of_order", deployment, event);
      return deployment.kind === "source"
        ? advance(deployment, event, "building")
        : reject("build_not_applicable", deployment, event);
    case "build_succeeded":
      return status === "building"
        ? advance(deployment, event, "ready")
        : reject("out_of_order", deployment, event);
    case "artifact_accepted":
      if (status !== "queued") return reject("out_of_order", deployment, event);
      return deployment.kind === "artifact"
        ? advance(deployment, event, "ready")
        : reject("build_required", deployment, event);
    case "preview_available":
      return status === "ready"
        ? advance(deployment, event, "preview_available")
        : reject("out_of_order", deployment, event);
  }
}
