import { describe, expect, test } from "bun:test";
import {
  receiveDeployment,
  type PreparationStage,
  transitionDeployment,
  type DeploymentEvent,
  type DeploymentPreparation,
  type DeploymentInputKind,
} from "./deployment-preparation";

const at = "2026-01-01T00:00:00.000Z";

function apply(
  start: DeploymentPreparation,
  events: readonly DeploymentEvent[],
): DeploymentPreparation {
  let current = start;
  for (const event of events) {
    const result = transitionDeployment(current, event);
    if (!result.ok) {
      throw new Error(`unexpected rejection: ${result.error.code}`);
    }
    current = result.deployment;
  }
  return current;
}

const validate: DeploymentEvent = { type: "validation_started", at };
const accept: DeploymentEvent = { type: "validation_passed", at };
const startBuild: DeploymentEvent = { type: "build_started", at };
const buildDone: DeploymentEvent = { type: "build_succeeded", at };
const artifactAccepted: DeploymentEvent = { type: "artifact_accepted", at };
const preview: DeploymentEvent = { type: "preview_available", at };
const fail: DeploymentEvent = { type: "failed", at, reason: "boom" };
const cancel: DeploymentEvent = { type: "cancelled", at };

const source = () => receiveDeployment({ id: "dep_1", kind: "source" });
const artifact = () => receiveDeployment({ id: "dep_2", kind: "artifact" });

describe("receiveDeployment", () => {
  test("starts in received with empty history", () => {
    expect(source()).toEqual({
      id: "dep_1",
      kind: "source",
      status: "received",
      history: [],
    });
  });
});

describe("happy paths", () => {
  test("source passes through building before ready and preview", () => {
    const done = apply(source(), [
      validate,
      accept,
      startBuild,
      buildDone,
      preview,
    ]);
    expect(done.status).toBe("preview_available");
    expect(done.history.map((entry) => entry.to)).toEqual([
      "validating",
      "queued",
      "building",
      "ready",
      "preview_available",
    ]);
  });

  test("artifact bypasses building", () => {
    const done = apply(artifact(), [
      validate,
      accept,
      artifactAccepted,
      preview,
    ]);
    expect(done.status).toBe("preview_available");
    expect(done.history.map((entry) => entry.to)).not.toContain("building");
  });

  test("history records from, to, event type and timestamp", () => {
    const next = apply(source(), [validate]);
    expect(next.history).toEqual([
      { from: "received", to: "validating", event: "validation_started", at },
    ]);
  });
});

describe("build requirements", () => {
  test("source cannot skip the build", () => {
    const queued = apply(source(), [validate, accept]);
    const result = transitionDeployment(queued, artifactAccepted);
    expect(result).toMatchObject({ ok: false, error: { code: "build_required" } });
  });

  test("artifact cannot start a build", () => {
    const queued = apply(artifact(), [validate, accept]);
    const result = transitionDeployment(queued, startBuild);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "build_not_applicable" },
    });
  });

  test("artifact cannot complete a build", () => {
    const queued = apply(artifact(), [validate, accept]);
    const result = transitionDeployment(queued, buildDone);
    expect(result).toMatchObject({ ok: false, error: { code: "out_of_order" } });
  });
});

describe("out-of-order events", () => {
  const kinds: DeploymentInputKind[] = ["source", "artifact"];
  for (const kind of kinds) {
    test(`${kind}: rejects skipping validation, queue and preview-before-ready`, () => {
      const start = receiveDeployment({ id: "d", kind });
      expect(transitionDeployment(start, accept)).toMatchObject({
        ok: false,
        error: { code: "out_of_order" },
      });
      expect(transitionDeployment(start, preview)).toMatchObject({
        ok: false,
        error: { code: "out_of_order" },
      });
      const validating = apply(start, [validate]);
      expect(transitionDeployment(validating, validate)).toMatchObject({
        ok: false,
        error: { code: "out_of_order" },
      });
    });
  }

  test("source cannot reach preview straight from building", () => {
    const building = apply(source(), [validate, accept, startBuild]);
    expect(transitionDeployment(building, preview)).toMatchObject({
      ok: false,
      error: { code: "out_of_order" },
    });
  });

  test("rejection reports current status and event type", () => {
    const result = transitionDeployment(source(), accept);
    expect(result).toEqual({
      ok: false,
      error: {
        code: "out_of_order",
        status: "received",
        event: "validation_passed",
      },
    });
  });

  test("rejection does not mutate the deployment", () => {
    const start = source();
    transitionDeployment(start, accept);
    expect(start.history).toEqual([]);
    expect(start.status).toBe("received");
  });
});

describe("failure and cancellation", () => {
  const preparing: Array<[PreparationStage, readonly DeploymentEvent[]]> = [
    ["received", []],
    ["validating", [validate]],
    ["queued", [validate, accept]],
    ["building", [validate, accept, startBuild]],
  ];

  for (const [status, events] of preparing) {
    test(`fail during ${status} records the stage and reason`, () => {
      const failed = apply(source(), [...events, fail]);
      expect(failed).toMatchObject({
        status: "failed",
        during: status,
        reason: "boom",
      });
      expect(failed.history.at(-1)).toEqual({
        from: status,
        to: "failed",
        event: "failed",
        at,
      });
    });

    test(`cancel during ${status} records the stage`, () => {
      const cancelled = apply(source(), [...events, cancel]);
      expect(cancelled).toMatchObject({ status: "cancelled", during: status });
    });
  }

  test("artifact deployments can fail or be cancelled while queued", () => {
    const queued = apply(artifact(), [validate, accept]);
    expect(apply(queued, [fail]).status).toBe("failed");
    expect(apply(queued, [cancel]).status).toBe("cancelled");
  });

  test("failed and cancelled are terminal", () => {
    const failed = apply(source(), [fail]);
    const cancelled = apply(source(), [cancel]);
    const everything = [
      validate,
      accept,
      startBuild,
      buildDone,
      artifactAccepted,
      preview,
      fail,
      cancel,
    ];
    for (const terminal of [failed, cancelled]) {
      for (const event of everything) {
        expect(transitionDeployment(terminal, event)).toEqual({
          ok: false,
          error: { code: "terminal", status: terminal.status, event: event.type },
        });
      }
    }
  });

  test("ready and preview_available cannot fail or be cancelled", () => {
    const ready = apply(source(), [validate, accept, startBuild, buildDone]);
    const previewed = apply(ready, [preview]);
    for (const state of [ready, previewed]) {
      for (const event of [fail, cancel]) {
        expect(transitionDeployment(state, event)).toEqual({
          ok: false,
          error: {
            code: "preparation_complete",
            status: state.status,
            event: event.type,
          },
        });
      }
    }
  });

  test("preview_available accepts no further events", () => {
    const previewed = apply(artifact(), [
      validate,
      accept,
      artifactAccepted,
      preview,
    ]);
    expect(transitionDeployment(previewed, preview)).toMatchObject({
      ok: false,
      error: { code: "out_of_order" },
    });
  });
});

describe("immutability", () => {
  test("transition returns a new frozen value and leaves the input intact", () => {
    const start = source();
    const result = transitionDeployment(start, validate);
    if (!result.ok) throw new Error("expected success");
    expect(result.deployment).not.toBe(start);
    expect(Object.isFrozen(result.deployment)).toBe(true);
    expect(Object.isFrozen(result.deployment.history)).toBe(true);
    expect(start.history).toHaveLength(0);
  });
});
