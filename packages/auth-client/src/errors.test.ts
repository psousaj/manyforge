import { describe, expect, test } from "bun:test";
import { mapAuthError } from "./errors";
import { AUTH_ERROR_CODES, type AuthErrorCode } from "./types";

describe("mapAuthError", () => {
  const cases: [string, number, AuthErrorCode][] = [
    ["INVALID_EMAIL_OR_PASSWORD", 401, "invalid_credentials"],
    ["INVALID_PASSWORD", 400, "invalid_credentials"],
    ["USER_ALREADY_EXISTS", 422, "email_taken"],
    ["USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", 422, "email_taken"],
    ["INVALID_EMAIL", 400, "invalid_email"],
    ["PASSWORD_TOO_SHORT", 400, "weak_password"],
    ["PASSWORD_TOO_LONG", 400, "weak_password"],
    ["VALIDATION_ERROR", 400, "invalid_request"],
    ["INVALID_CALLBACK_URL", 403, "invalid_request"],
    ["PROVIDER_NOT_FOUND", 404, "provider_unavailable"],
    ["INVALID_ORIGIN", 403, "forbidden_origin"],
    ["MISSING_OR_NULL_ORIGIN", 403, "forbidden_origin"],
    ["SESSION_EXPIRED", 401, "unauthorized"],
  ];
  for (const [code, status, expected] of cases) {
    test(`${code} (${status}) -> ${expected}`, () => {
      expect(mapAuthError({ status, body: { code, message: "ignored" } })).toEqual({ code: expected, status });
    });
  }

  test("a rate limit is recognized by status, with or without a body", () => {
    expect(mapAuthError({ status: 429, body: {} })).toEqual({ code: "rate_limited", status: 429 });
    expect(mapAuthError({ status: 429, body: { code: "SOMETHING_ELSE" } })).toEqual({ code: "rate_limited", status: 429 });
    expect(mapAuthError({ status: 429 })).toEqual({ code: "rate_limited", status: 429 });
  });

  test("ManyForge's gateway bodies and empty responses are classified", () => {
    expect(mapAuthError({ status: 503, body: { error: { code: "auth_busy" } } })).toEqual({ code: "unavailable", status: 503 });
    // Auth disabled or not provisioned: an empty 404. A failed instance: an empty 500.
    expect(mapAuthError({ status: 404, body: {} })).toEqual({ code: "unavailable", status: 404 });
    expect(mapAuthError({ status: 500, body: {} })).toEqual({ code: "server_error", status: 500 });
    expect(mapAuthError({ status: 504 })).toEqual({ code: "unavailable", status: 504 });
    expect(mapAuthError({ status: 401, body: {} })).toEqual({ code: "unauthorized", status: 401 });
    expect(mapAuthError({ status: 413, body: {} })).toEqual({ code: "invalid_request", status: 413 });
  });

  test("an unknown Better Auth code becomes `unknown` and the raw string never leaks", () => {
    for (const code of ["FAILED_TO_CREATE_USER", "A_FUTURE_CODE", "constructor", "__proto__", "toString", ""]) {
      const mapped = mapAuthError({ status: 400, body: { code, message: "m" } });
      expect(mapped).toEqual({ code: "unknown", status: 400 });
      expect(Object.keys(mapped).sort()).toEqual(["code", "status"]);
    }
  });

  test("garbage input stays inside the stable set and keeps a sane status", () => {
    const inputs: unknown[] = [undefined, null, "x", 7, [], { code: 5 }, { error: "x" }, { error: { code: 1 } }];
    for (const body of inputs) {
      for (const status of [undefined, "401", -1, 1.5, Number.NaN, 0, 200, 302, 418, 599]) {
        const mapped = mapAuthError({ status, body });
        expect(AUTH_ERROR_CODES).toContain(mapped.code);
        expect(Number.isInteger(mapped.status) && mapped.status >= 0).toBe(true);
      }
    }
    expect(mapAuthError({ status: "401", body: {} })).toEqual({ code: "unknown", status: 0 });
    expect(mapAuthError({ status: 200, body: {} })).toEqual({ code: "unknown", status: 200 });
  });
});
