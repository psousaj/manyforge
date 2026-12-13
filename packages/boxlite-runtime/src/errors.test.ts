import { describe, expect, test } from "bun:test";
import { SandboxError } from "@manyforge/sandbox";
import { BoxliteFailure, mapBoxliteError, sanitizeDiagnostic } from "./errors";

const sdk = {
  errorCode: (error: unknown): string | undefined => (error as { boxliteCode?: string }).boxliteCode,
};
const coded = (boxliteCode: string, message: string): Error => Object.assign(new Error(message), { boxliteCode });

describe("mapBoxliteError", () => {
  const cases: ReadonlyArray<[string, string, string]> = [
    ["not_found", "not found: box", "not_found"],
    ["already_exists", "already exists: x", "conflict"],
    ["invalid_state", "invalid state: x", "conflict"],
    ["stopped", "stopped: x", "conflict"],
    ["resource_exhausted", "resource exhausted: x", "capacity_exhausted"],
    ["engine_unavailable", "engine reported an error: The VM failed to start.", "unavailable_runtime"],
    ["config_error", "configuration error: The sandbox could not be initialized on this host.", "unavailable_runtime"],
    ["image_pull_failed", "images error: pull", "unavailable_runtime"],
    ["storage_error", "storage error: Failed to pull image [UNAUTHORIZED]", "unavailable_runtime"],
    ["internal", "internal error: execution timed out", "timeout"],
    ["invalid_argument", "invalid argument: cpus must be finite", "unavailable_runtime"],
    ["internal", "internal error: Failed to acquire runtime lock at /h: Another BoxliteRuntime is already using directory: /h", "conflict"],
  ];
  for (const [boxliteCode, message, expected] of cases) {
    test(`${boxliteCode} -> ${expected}`, () => {
      expect(mapBoxliteError(coded(boxliteCode, message), sdk).code).toBe(expected as never);
    });
  }

  test("unknown and non-BoxLite failures are unavailable_runtime", () => {
    expect(mapBoxliteError(new TypeError("boom"), sdk).code).toBe("unavailable_runtime");
    expect(mapBoxliteError("string failure", sdk).code).toBe("unavailable_runtime");
    expect(mapBoxliteError(undefined, sdk).code).toBe("unavailable_runtime");
  });

  test("disk exhaustion on the host maps to capacity_exhausted", () => {
    expect(mapBoxliteError(Object.assign(new Error("write"), { code: "ENOSPC" }), sdk).code).toBe("capacity_exhausted");
  });

  test("typed errors pass through untouched and a throwing errorCode is tolerated", () => {
    const typed = new SandboxError({ code: "cancelled" });
    expect(mapBoxliteError(typed, sdk)).toBe(typed);
    const throwing = { errorCode: (): never => { throw new Error("x"); } };
    expect(mapBoxliteError(new Error("y"), throwing).code).toBe("unavailable_runtime");
  });

  test("never forwards SDK text, including BoxLite's misleading Cause line", () => {
    const raw = [
      "configuration error: The sandbox could not be initialized on this host.",
      "bwrap: error while loading shared libraries: libcap.so.2: cannot open shared object file",
      "Cause: AppArmor restricts user namespaces",
      "path /tenants/acme/secret.txt",
    ].join("\n");
    const seen: string[] = [];
    const error = mapBoxliteError(coded("config_error", raw), sdk, (diagnostic) => seen.push(diagnostic));
    expect(error.message).toBe("sandbox runtime unavailable");
    expect(error.message).not.toContain("acme");
    expect(error.message).not.toContain("AppArmor");
    expect(JSON.stringify(error.detail)).not.toContain("acme");
    // The operator diagnostic keeps the real stderr line and drops the misleading heuristic.
    expect(seen[0]).toContain("libcap.so.2");
    expect(seen[0]).not.toContain("AppArmor");
    expect(error.cause).toBeInstanceOf(BoxliteFailure);
    expect((error.cause as BoxliteFailure).message).not.toContain("AppArmor");
  });
});

describe("sanitizeDiagnostic", () => {
  test("strips control characters and bounds the length", () => {
    expect(sanitizeDiagnostic("a\u0000b\u001b[31m")).toBe("a b [31m");
    expect(sanitizeDiagnostic("x".repeat(5000)).length).toBe(512);
    expect(sanitizeDiagnostic("Cause: nope\n  cause: also nope")).toBe("");
  });
});
