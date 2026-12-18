import type { z } from "zod";

/**
 * The one HTTP core of the dashboard. Every request goes to the same origin as the page, carries
 * the session cookie (`credentials: "same-origin"`) and the anti-CSRF header the forge requires
 * from the dashboard, and every JSON answer is validated with a Zod schema before it reaches a
 * screen. Nothing here ever holds a token: the session lives in an HttpOnly cookie.
 */
export const DASHBOARD_HEADER = "X-ManyForge-Dashboard";
export const DASHBOARD_HEADER_VALUE = "1";

/** A non-2xx answer, a network failure or an answer that does not match its schema. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly retryAfterSeconds: number | null;

  constructor(init: { status: number; code: string; message: string; details?: unknown; retryAfterSeconds?: number | null }) {
    super(init.message);
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }
}

export const isApiError = (value: unknown): value is ApiError => value instanceof ApiError;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type HttpOptions = {
  readonly fetch: FetchLike;
  /** Called on any 401 from a `/v1` route: the session is gone. */
  readonly onUnauthorized: () => void;
};

export type RequestSpec<S extends z.ZodType | null> = {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  /** `null` when the answer has no body worth reading (204). */
  readonly schema: S;
  readonly signal?: AbortSignal;
};

export type HttpResult<S extends z.ZodType | null> = S extends z.ZodType ? z.output<S> : undefined;

const ALLOWED_PREFIXES = ["/v1/", "/dashboard/api/"];

/** Headers every dashboard request sends. Exported so the XHR upload path uses the same ones. */
export function baseHeaders(): Record<string, string> {
  return { Accept: "application/json", [DASHBOARD_HEADER]: DASHBOARD_HEADER_VALUE };
}

export function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Reads the API's fixed error shape `{error: {code, message, details?}}`. */
export function errorFromBody(status: number, body: unknown, retryAfterSeconds: number | null): ApiError {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === "object" && error !== null) {
      const { code, message, details } = error as { code?: unknown; message?: unknown; details?: unknown };
      if (typeof code === "string" && typeof message === "string") {
        return new ApiError({ status, code, message, details, retryAfterSeconds });
      }
    }
  }
  return new ApiError({ status, code: "unexpected_response", message: `HTTP ${status}`, retryAfterSeconds });
}

export function buildUrl(path: string, query?: RequestSpec<null>["query"]): string {
  if (!ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix)) || path.includes("..") || path.includes("//")) {
    throw new ApiError({ status: 0, code: "invalid_path", message: "invalid request path" });
  }
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Percent-encodes one path segment (ids, hostnames, provider names). */
export const seg = (value: string): string => encodeURIComponent(value);

export function createHttp(options: HttpOptions) {
  async function request<S extends z.ZodType | null>(spec: RequestSpec<S>): Promise<HttpResult<S>> {
    const url = buildUrl(spec.path, spec.query);
    const headers = baseHeaders();
    const init: RequestInit = { method: spec.method, headers, credentials: "same-origin", cache: "no-store", redirect: "error" };
    if (spec.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(spec.body);
    }
    if (spec.signal) init.signal = spec.signal;

    let response: Response;
    try {
      response = await options.fetch(url, init);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
      throw new ApiError({ status: 0, code: "network_error", message: "network error" });
    }

    const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const error = errorFromBody(response.status, body, retryAfter);
      if (response.status === 401 && spec.path.startsWith("/v1/")) options.onUnauthorized();
      throw error;
    }

    const schema = spec.schema;
    if (schema === null || response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return undefined as HttpResult<S>;
    }
    const body: unknown = await response.json().catch(() => {
      throw new ApiError({ status: response.status, code: "invalid_response", message: "response is not JSON" });
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError({ status: response.status, code: "invalid_response", message: "unexpected response shape" });
    }
    return parsed.data as HttpResult<S>;
  }

  return { request };
}

export type Http = ReturnType<typeof createHttp>;
