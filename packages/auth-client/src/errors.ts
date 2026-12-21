import type { AuthError, AuthErrorCode } from "./types.js";

/** Better Auth 1.7.30 error codes (`BASE_ERROR_CODES`) that map to a stable code. */
const BY_BETTER_AUTH_CODE: ReadonlyMap<string, AuthErrorCode> = new Map<string, AuthErrorCode>(Object.entries({
  INVALID_EMAIL_OR_PASSWORD: "invalid_credentials",
  INVALID_PASSWORD: "invalid_credentials",
  USER_ALREADY_EXISTS: "email_taken",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "email_taken",
  INVALID_EMAIL: "invalid_email",
  PASSWORD_TOO_SHORT: "weak_password",
  PASSWORD_TOO_LONG: "weak_password",
  VALIDATION_ERROR: "invalid_request",
  MISSING_FIELD: "invalid_request",
  BODY_MUST_BE_AN_OBJECT: "invalid_request",
  FIELD_NOT_ALLOWED: "invalid_request",
  INVALID_CALLBACK_URL: "invalid_request",
  INVALID_REDIRECT_URL: "invalid_request",
  INVALID_ERROR_CALLBACK_URL: "invalid_request",
  INVALID_NEW_USER_CALLBACK_URL: "invalid_request",
  CALLBACK_URL_REQUIRED: "invalid_request",
  PROVIDER_NOT_FOUND: "provider_unavailable",
  INVALID_ORIGIN: "forbidden_origin",
  MISSING_OR_NULL_ORIGIN: "forbidden_origin",
  CROSS_SITE_NAVIGATION_LOGIN_BLOCKED: "forbidden_origin",
  SESSION_EXPIRED: "unauthorized",
  // ManyForge's own gateway code, answered with 503.
  auth_busy: "unavailable",
} satisfies Record<string, AuthErrorCode>));

function rawCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.code === "string") return record.code;
  // ManyForge's gateway answers `{"error":{"code":"..."}}`.
  const nested = record.error;
  if (typeof nested === "object" && nested !== null && typeof (nested as Record<string, unknown>).code === "string") {
    return (nested as Record<string, string>).code;
  }
  return undefined;
}

function byStatus(status: number): AuthErrorCode {
  if (status === 429) return "rate_limited";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden_origin";
  if (status === 404 || status === 502 || status === 503 || status === 504) return "unavailable";
  if (status >= 500) return "server_error";
  if (status >= 400) return "invalid_request";
  return "unknown";
}

/**
 * Maps whatever a failed request produced (Better Auth's error object, ManyForge's gateway body,
 * or nothing at all for an empty `404`/`500`) to the stable `{code, status}`.
 *
 * - A rate limit is recognized by its status first, because that response has no Better Auth code.
 * - A body code this client knows maps to its stable code.
 * - A body code it does not know is `unknown`: the raw string never leaves this function.
 * - No body code at all (an empty `404`, `500`, a proxy error page) is classified by status.
 */
export function mapAuthError(failure: { readonly status?: unknown; readonly body?: unknown }): AuthError {
  const status = typeof failure.status === "number" && Number.isInteger(failure.status) && failure.status >= 0 ? failure.status : 0;
  if (status === 429) return { code: "rate_limited", status };
  const code = rawCode(failure.body);
  if (code !== undefined) return { code: BY_BETTER_AUTH_CODE.get(code) ?? "unknown", status };
  return { code: status === 0 ? "unknown" : byStatus(status), status };
}

/** The error for a request that never produced a response. */
export const NETWORK_ERROR: AuthError = Object.freeze({ code: "network", status: 0 });
