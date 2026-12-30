import { describe, expect, test } from "bun:test";
import { supervisorEventLogLine } from "./hosting-runtime";

describe("supervisor event logging", () => {
  test("logs a ready event with fixed IDs and kind, excluding environment values and URLs", () => {
    const event = {
      event: "ready",
      instanceId: "rin_test",
      projectId: "prj_test",
      env: { DATABASE_URL: "postgres://user:secret@private/db" },
      url: "https://private.example/",
    };

    const line = supervisorEventLogLine(event, "production");

    expect(line).toBe("manyforge-runtime: instance ready rin_test project=prj_test kind=production");
    expect(line).not.toContain("postgres://");
    expect(line).not.toContain("https://");
    expect(line).not.toContain("secret");
  });

  test("uses the preview kind and preserves existing fixed failure logging", () => {
    expect(
      supervisorEventLogLine({ event: "ready", instanceId: "rin_preview", projectId: "prj_test" }, "preview"),
    ).toBe("manyforge-runtime: instance ready rin_preview project=prj_test kind=preview");
    expect(supervisorEventLogLine({ event: "provision_failed", projectId: "prj_test" })).toBe(
      "manyforge-runtime: provision_failed project=prj_test",
    );
  });

  test("logs an egress change with the policy and the kind of credential, nothing else", () => {
    for (const by of ["operator_session", "admin_token", "mcp_grant"]) {
      expect(supervisorEventLogLine({ event: "egress_changed", projectId: "prj_test", detail: "public_internet", by })).toBe(
        `manyforge-runtime: egress public_internet project=prj_test by=${by}`,
      );
    }
    expect(supervisorEventLogLine({ event: "egress_changed", projectId: "prj_test", detail: "none", by: "mfk_secret" })).toBeUndefined();
    expect(supervisorEventLogLine({ event: "egress_changed", projectId: "prj_test", detail: "anything", by: "admin_token" })).toBeUndefined();
  });

  test("logs rollout terminal events with validated IDs and a fixed outcome only", () => {
    const event = {
      event: "rollout_finished",
      rolloutId: "rol_123",
      projectId: "prj_test",
      outcome: "failed",
      targetUrl: "https://private.example",
      secret: "private-password",
    };
    for (const outcome of ["completed", "failed", "abandoned"] as const) {
      expect(supervisorEventLogLine({ ...event, outcome })).toBe(`manyforge-runtime: rollout rol_123 project=prj_test ${outcome}`);
    }
    expect(supervisorEventLogLine({
      event: "rollout_finished",
      rolloutId: "rol_123\nsecret",
      projectId: "prj_test",
      outcome: "completed",
    })).toBeUndefined();
  });
});
