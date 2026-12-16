/**
 * Reverse proxy from the gateways to dynamic instances (ADR 0012, issue #14 block 5).
 *
 * Trust model (read before changing anything):
 * - **The upstream never comes from the request.** The only inputs that select an instance are the host label
 *   (a validated project id or preview id, parsed by the gateway) and, for production, the release pointer read on
 *   this request. The endpoint comes from the supervisor's `routeFor` and nothing else: no header, path, query or
 *   absolute-form target of the request is ever used to choose, build or rewrite where the request goes. Only a
 *   loopback endpoint is accepted; anything else is refused as a bad gateway.
 * - A route whose `liveDigest` is not the digest the gateway meant to serve (the pointer, or the preview's own
 *   digest) is a 503 with `Retry-After`, never a response from the wrong release. The supervisor's lease is held for
 *   the whole response stream and released exactly once.
 * - Request and response headers are rebuilt, not passed through: hop-by-hop headers (and those named in
 *   `Connection`) are dropped, every client-supplied forwarding or identity header (`Forwarded`, `X-Forwarded-*`,
 *   `X-Real-IP`, `CF-Connecting-IP`, `X-ManyForge-*`) is replaced by values the gateway computes, the preview access
 *   cookie never reaches the tenant's code, and the tenant's response cannot set the preview or auth cookies, nor
 *   (flat layout) a cookie that names a `Domain`, which would reach every other tenant on the shared base domain.
 * - Bodies are streamed in both directions without buffering and without decompression; the request body is capped,
 *   every phase has a deadline, and concurrency is bounded per instance and globally.
 * - WebSockets are not supported (`501`). Requests with `Upgrade` never reach the instance.
 */
import { request as httpRequest, type Agent, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { PREVIEW_COOKIE_NAME } from "./access";
import { AUTH_COOKIE_NAME_PREFIX, LEGACY_AUTH_COOKIE_NAME_PREFIX, selectClientIp, type PeerInfo } from "./auth-route";
import type { HostLayout } from "./host";
import { parseServePath, type RequestTarget } from "./path";
import { bare } from "./serve";

export const DEFAULT_MAX_REQUEST_BYTES = 10 * 1024 * 1024;
export const CONNECT_TIMEOUT_MS = 5_000;
export const HEADERS_TIMEOUT_MS = 60_000;
export const TOTAL_TIMEOUT_MS = 300_000;
/** Bun's per-request idle timeout for a proxied request, seconds (the listener default is 30). */
export const PROXY_SERVER_TIMEOUT_SECONDS = 120;
export const MAX_INFLIGHT_PER_INSTANCE = 64;
export const MAX_INFLIGHT_TOTAL = 512;
/** One client address may hold this many of an instance's slots at once; the rest are 429. */
export const MAX_INFLIGHT_PER_CLIENT = 16;
export const RETRY_AFTER_SECONDS = "5";
export const ALLOWED_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

/** What the proxy needs of the supervisor's `routeFor` (structural, so this package does not depend on hosting). */
export type RouteLike =
  | {
      readonly ok: true;
      readonly endpoint: { readonly host: string; readonly port: number };
      readonly liveDigest: string;
      readonly instanceId: string;
      release(): void;
    }
  | { readonly ok: false; readonly reason: string };

export type DynamicRouter = {
  routeFor(target: { readonly kind: "site"; readonly projectId: string } | { readonly kind: "preview"; readonly previewId: string }): RouteLike;
};

export type DynamicRuntimes = { get(projectId: string, digest: string): unknown };

/** The signed-in user of one session, as the SSR app receives it (ADR 0014 B6). Fixed fields, no token. */
export type SessionUserView = {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly emailVerified: boolean;
  readonly sessionId: string;
  readonly expiresAt: string;
};

export type SessionState = "authenticated" | "anonymous" | "unavailable" | "disabled";

/** What `resolveSession` answers: the user (only when `authenticated`), else a fixed state. */
export type SessionLookup =
  | { readonly state: "authenticated"; readonly user: SessionUserView }
  | { readonly state: Exclude<SessionState, "authenticated"> };

export type DynamicHostingOptions = {
  readonly router: DynamicRouter;
  /** `artifact_runtimes`: a row means the digest is a dynamic artifact. */
  readonly runtimes: DynamicRuntimes;
  /** Request body cap in bytes (`MANYFORGE_RUNTIME_MAX_REQUEST_BYTES`); default 10 MiB. */
  readonly maxRequestBytes?: number;
  readonly connectTimeoutMs?: number;
  readonly headersTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly maxInflightPerInstance?: number;
  readonly maxInflightTotal?: number;
  readonly maxInflightPerClient?: number;
  /**
   * Resolves the signed-in user of a request for an SSR app (ADR 0014 B6). Absent: auth is off, and the app gets
   * `x-manyforge-auth-state: disabled`. The result never contains a session token.
   */
  readonly resolveSession?: (projectId: string, cookieHeader: string | null, surface: "site" | "preview", clientIp: string | undefined) => Promise<SessionLookup>;
  /** For tests: the HTTP agent that dials the instance. */
  readonly agent?: Agent;
};

export type ProxyInput = {
  readonly request: Request;
  /** The raw request target; the authority is the validated public host the gateway matched. */
  readonly target: RequestTarget;
  readonly surface: "site" | "preview";
  readonly projectId: string;
  /** Preview id (preview surface only). */
  readonly previewId?: string;
  /** Immutable row generation authorized by the preview gateway for this request. */
  readonly previewGenerationId?: number;
  /** The digest the gateway means to serve: the pointer read on this request, or the preview's digest. */
  readonly expectedDigest: string;
  readonly layout: HostLayout;
  /**
   * The request arrived on a customer's own domain (issue #15). Whatever the layout, a tenant's `Set-Cookie` that names a `Domain`
   * is dropped: it would scope the cookie beyond the one host the customer pointed at ManyForge.
   */
  readonly customHost?: boolean;
  readonly peer: PeerInfo | undefined;
  readonly trustedProxies: ReadonlySet<string>;
};

export type DynamicHosting = {
  /** True when `(projectId, digest)` is a dynamic artifact (positive answers are cached: the row is immutable). */
  isDynamic(projectId: string, digest: string): boolean;
  handle(input: ProxyInput): Promise<Response>;
  /** Requests currently in flight through this proxy (tests, status). */
  inflight(): number;
};

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Headers a client must not be able to set for the tenant's code. */
const CLIENT_IDENTITY_HEADERS = new Set(["forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip"]);

function namedInConnection(value: string | null | undefined): Set<string> {
  const names = new Set<string>();
  for (const part of (value ?? "").split(",")) {
    const name = part.trim().toLowerCase();
    if (name !== "") names.add(name);
  }
  return names;
}

/**
 * `Cookie` without the gateway's own credentials: the preview access cookie and the ManyForge Auth session cookies
 * (`__Host-mf_auth.*`). An SSR app must never receive the visitor's session token, or the preview's access cookie.
 */
export function cookieWithoutGatewayCookies(header: string | null): string | undefined {
  if (header === null) return undefined;
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (part === "") return false;
      const name = part.slice(0, Math.max(part.indexOf("="), 0)).trim();
      return name !== PREVIEW_COOKIE_NAME && !name.startsWith(AUTH_COOKIE_NAME_PREFIX) && !name.startsWith(LEGACY_AUTH_COOKIE_NAME_PREFIX);
    });
  return kept.length === 0 ? undefined : kept.join("; ");
}

/** The headers the instance sees: rebuilt from an allowlist of what to drop, plus values the gateway computes. */
export function buildUpstreamHeaders(request: Request, authority: string, clientIp: string | undefined): Record<string, string> {
  const connection = namedInConnection(request.headers.get("connection"));
  const out: Record<string, string> = {};
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || connection.has(lower)) continue;
    if (CLIENT_IDENTITY_HEADERS.has(lower) || lower.startsWith("x-forwarded-") || lower.startsWith("x-manyforge-")) continue;
    // The client's `Content-Length` is never forwarded as it is: the proxy sends a length only when it has counted exactly
    // that many bytes (see `forward`), and chunked otherwise.
    if (lower === "host" || lower === "cookie" || lower === "content-length") continue;
    out[lower] = value;
  }
  out.host = authority;
  out["x-forwarded-host"] = authority;
  out["x-forwarded-proto"] = "https";
  if (clientIp !== undefined) out["x-forwarded-for"] = clientIp;
  const cookie = cookieWithoutGatewayCookies(request.headers.get("cookie"));
  if (cookie !== undefined) out.cookie = cookie;
  return out;
}

/** True when a `Set-Cookie` line must not reach the client. */
export function dropSetCookie(line: string, layout: HostLayout, customHost = false): boolean {
  const eq = line.indexOf("=");
  const name = line.slice(0, Math.max(eq, 0)).trim();
  if (name === PREVIEW_COOKIE_NAME || name.startsWith(AUTH_COOKIE_NAME_PREFIX) || name.startsWith(LEGACY_AUTH_COOKIE_NAME_PREFIX)) return true;
  if (layout === "flat" || customHost) {
    // Attributes follow the first `;`. A `Domain` attribute would scope the cookie to the shared base domain.
    for (const attribute of line.split(";").slice(1)) {
      if (attribute.trim().toLowerCase().startsWith("domain")) return true;
    }
  }
  return false;
}

function isLoopback(host: string): boolean {
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) === 6) return host === "::1";
  return false;
}

const html = (status: number, title: string, text: string, extra: Record<string, string> = {}) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="robots" content="noindex"></head><body><h1>${title}</h1><p>${text}</p></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex",
        "Retry-After": RETRY_AFTER_SECONDS,
        ...extra,
      },
    },
  );

function unavailable(reason: string, surface: "site" | "preview"): Response {
  const robots = surface === "preview" ? { "X-Robots-Tag": "noindex" } : {};
  switch (reason) {
    case "unknown":
      return bare(404, robots);
    case "paused":
      return html(
        503,
        "Preview paused",
        "This preview has no running instance (its lifetime ended or it was paused to make room). Ask whoever shared it to restart the preview.",
      );
    case "failed":
      return bare(503, robots); // no Retry-After: it will not recover by itself
    default: // starting, restarting, unavailable, not_dynamic (a race with a publish)
      return bare(503, { "Retry-After": RETRY_AFTER_SECONDS, ...robots });
  }
}

export function createDynamicHosting(options: DynamicHostingOptions): DynamicHosting {
  const { router, runtimes } = options;
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const connectMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const headersMs = options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
  const totalMs = options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const perInstance = options.maxInflightPerInstance ?? MAX_INFLIGHT_PER_INSTANCE;
  const globalLimit = options.maxInflightTotal ?? MAX_INFLIGHT_TOTAL;
  const perClient = options.maxInflightPerClient ?? MAX_INFLIGHT_PER_CLIENT;
  const inflightByClient = new Map<string, number>();
  const dynamicDigests = new Set<string>();
  const inflightByInstance = new Map<string, number>();
  let inflightTotal = 0;

  function isDynamic(projectId: string, digest: string): boolean {
    const key = `${projectId}/${digest}`;
    if (dynamicDigests.has(key)) return true;
    if (runtimes.get(projectId, digest) === undefined) return false; // a static artifact is not cached: the row may be rebuilt
    if (dynamicDigests.size >= 4096) dynamicDigests.clear();
    dynamicDigests.add(key);
    return true;
  }

  const base64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

  /** The `x-manyforge-auth-*` headers the instance receives (ADR 0014 B6): the state, and the user only when signed in. */
  async function resolveAuthHeaders(input: ProxyInput, clientIp: string | undefined): Promise<Record<string, string>> {
    if (options.resolveSession === undefined) return { "x-manyforge-auth-state": "disabled" };
    const resolution = await options.resolveSession(input.projectId, input.request.headers.get("cookie"), input.surface, clientIp);
    if (resolution.state === "authenticated") {
      return {
        "x-manyforge-auth-state": "authenticated",
        "x-manyforge-auth-user": base64url(JSON.stringify(resolution.user)),
      };
    }
    return { "x-manyforge-auth-state": resolution.state };
  }

  async function handle(input: ProxyInput): Promise<Response> {
    const { request, target, surface } = input;
    const preview = surface === "preview";
    const robots: Record<string, string> = preview ? { "X-Robots-Tag": "noindex" } : {};

    if (!(ALLOWED_METHODS as readonly string[]).includes(request.method)) {
      return bare(405, { Allow: ALLOWED_METHODS.join(", "), ...robots });
    }
    if (request.headers.has("upgrade")) {
      return new Response("websocket_unsupported", {
        status: 501,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...robots },
      });
    }
    const path = parseServePath(target.rawPath);
    if (path === undefined) return bare(400, robots);
    if (path.segments[0] === ".manyforge") return bare(404, robots); // platform data, never the app's

    const declared = request.headers.get("content-length");
    if (declared !== null) {
      if (!/^[0-9]{1,16}$/.test(declared)) return bare(400, robots);
      if (Number(declared) > maxRequestBytes) return bare(413, robots);
    }

    const clientIp = selectClientIp(input.peer?.requestIP(request)?.address, request.headers.get("x-forwarded-for"), input.trustedProxies);
    const route = router.routeFor(
      surface === "site"
        ? { kind: "site", projectId: input.projectId }
        : {
            kind: "preview",
            previewId: input.previewId as string,
            ...(input.previewGenerationId === undefined ? {} : { previewGenerationId: input.previewGenerationId }),
          },
    );
    if (!route.ok) return unavailable(route.reason, surface);
    const clientKey = `${route.instanceId}/${clientIp ?? "unknown"}`;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      route.release();
      inflightTotal -= 1;
      const left = (inflightByInstance.get(route.instanceId) ?? 1) - 1;
      if (left <= 0) inflightByInstance.delete(route.instanceId);
      else inflightByInstance.set(route.instanceId, left);
      const mine = (inflightByClient.get(clientKey) ?? 1) - 1;
      if (mine <= 0) inflightByClient.delete(clientKey);
      else inflightByClient.set(clientKey, mine);
    };
    inflightTotal += 1;
    inflightByInstance.set(route.instanceId, (inflightByInstance.get(route.instanceId) ?? 0) + 1);
    inflightByClient.set(clientKey, (inflightByClient.get(clientKey) ?? 0) + 1);

    // Everything below must end in `release()`: on every early return, on error, and when the body ends.
    try {
      if (route.liveDigest !== input.expectedDigest) {
        release();
        return bare(503, { "Retry-After": RETRY_AFTER_SECONDS, ...robots }); // the route and the release disagree: never serve the wrong one
      }
      if (!isLoopback(route.endpoint.host) || !Number.isInteger(route.endpoint.port) || route.endpoint.port < 1 || route.endpoint.port > 65535) {
        release();
        return bare(502, robots);
      }
      if (inflightTotal > globalLimit || (inflightByInstance.get(route.instanceId) ?? 0) > perInstance) {
        release();
        return bare(503, { "Retry-After": RETRY_AFTER_SECONDS, ...robots });
      }
      if ((inflightByClient.get(clientKey) ?? 0) > perClient) {
        release();
        return bare(429, { "Retry-After": RETRY_AFTER_SECONDS, ...robots }); // one address cannot hold the instance's slots
      }
      try {
        // Bun's per-request idle timeout (the listener default is 30 s) is raised for proxied requests only.
        (input.peer as { timeout?: (request: Request, seconds: number) => void } | undefined)?.timeout?.(request, PROXY_SERVER_TIMEOUT_SECONDS);
      } catch {
        // not a Bun server (tests)
      }
      const authHeaders = await resolveAuthHeaders(input, clientIp);
      const protectCache = authHeaders["x-manyforge-auth-state"] !== "disabled";
      const headers = { ...buildUpstreamHeaders(request, target.authority, clientIp), ...authHeaders };
      const hasBody = request.body !== null && request.method !== "GET" && request.method !== "HEAD";
      // A length goes upstream only when the pump counts exactly that many bytes; without a declared one the body is chunked.
      // Nothing is declared for a request without a body.
      const declaredLength = hasBody && declared !== null ? Number(declared) : undefined;
      const query = target.rawQuery === undefined ? "" : `?${target.rawQuery}`;
      return await forward({
        endpoint: route.endpoint,
        method: request.method,
        path: `${target.rawPath}${query}`,
        headers: !hasBody ? headers : declaredLength !== undefined ? { ...headers, "content-length": String(declaredLength) } : { ...headers, "transfer-encoding": "chunked" },
        body: request.body,
        hasBody,
        ...(declaredLength !== undefined ? { declaredLength } : {}),
        surface,
        protectCache,
        layout: input.layout,
        customHost: input.customHost === true,
        release,
      });
    } catch {
      release();
      return bare(502, robots);
    }
  }

  type Forward = {
    readonly endpoint: { readonly host: string; readonly port: number };
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly hasBody: boolean;
    /** The `Content-Length` sent upstream; the pump refuses a body that is not exactly this long. */
    readonly declaredLength?: number;
    readonly surface: "site" | "preview";
    readonly protectCache: boolean;
    readonly layout: HostLayout;
    readonly customHost: boolean;
    readonly release: () => void;
  };

  function forward(f: Forward): Promise<Response> {
    const robots: Record<string, string> = f.surface === "preview" ? { "X-Robots-Tag": "noindex" } : {};
    return new Promise<Response>((resolve) => {
      let settled = false;
      let bodyTooLarge = false;
      let bodyMismatch = false;
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const clear = () => {
        for (const timer of timers) clearTimeout(timer);
        timers.length = 0;
      };
      const answer = (response: Response) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      const fail = (status: number) => {
        clear();
        req.destroy();
        f.release();
        answer(bare(status, robots));
      };

      const req = httpRequest({
        host: f.endpoint.host,
        port: f.endpoint.port,
        method: f.method,
        path: f.path,
        headers: f.headers,
        setHost: false,
        ...(options.agent !== undefined ? { agent: options.agent } : { agent: false }),
      });
      timers.push(setTimeout(() => fail(504), headersMs)); // to the response headers
      req.on("socket", (socket) => {
        if (socket.connecting) {
          const timer = setTimeout(() => fail(502), connectMs);
          timers.push(timer);
          socket.once("connect", () => clearTimeout(timer));
        }
      });
      req.on("error", () => {
        if (settled) return;
        fail(bodyTooLarge ? 413 : bodyMismatch ? 400 : 502);
      });
      req.on("response", (res) => {
        // Headers arrived: the headers timer ends, the total deadline keeps running.
        clear();
        timers.push(
          setTimeout(() => {
            res.destroy();
          }, totalMs),
        );
        const response = buildResponse(res, f, () => {
          clear();
          f.release();
        });
        if (response === undefined) {
          clear();
          res.destroy();
          f.release();
          answer(bare(502, robots));
          return;
        }
        answer(response);
      });
      // The total deadline also covers a request that never gets a response.
      timers.push(
        setTimeout(() => {
          if (!settled) fail(504);
        }, totalMs),
      );

      if (f.hasBody && f.body !== null) {
        void pump(f.body, req, maxRequestBytes, f.declaredLength, () => {
          bodyTooLarge = true;
        }, () => {
          bodyMismatch = true;
        }).catch(() => req.destroy());
      } else {
        req.end();
      }
    });
  }

  /**
   * Streams the request body into the upstream request, cutting it off above the cap. With a declared length the body
   * must be exactly that long (counted here, as it is sent): a longer or a shorter one is refused, never passed on with a
   * length that is not the truth.
   */
  async function pump(
    body: ReadableStream<Uint8Array>,
    req: ReturnType<typeof httpRequest>,
    limit: number,
    expected: number | undefined,
    onTooLarge: () => void,
    onMismatch: () => void,
  ): Promise<void> {
    const reader = body.getReader();
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          onTooLarge();
          req.destroy(new Error("request body too large"));
          return;
        }
        if (expected !== undefined && total > expected) {
          onMismatch();
          req.destroy(new Error("request body longer than its Content-Length"));
          return;
        }
        if (!req.write(value)) await new Promise<void>((resolve) => req.once("drain", resolve));
      }
      if (expected !== undefined && total !== expected) {
        onMismatch();
        req.destroy(new Error("request body shorter than its Content-Length"));
        return;
      }
      req.end();
    } finally {
      reader.releaseLock?.();
    }
  }

  return { isDynamic, handle, inflight: () => inflightTotal };
}

/** The client-facing response: filtered headers and a body stream whose end releases the lease exactly once. */
function buildResponse(
  res: IncomingMessage,
  f: { readonly method: string; readonly surface: "site" | "preview"; readonly protectCache: boolean; readonly layout: HostLayout; readonly customHost: boolean },
  done: () => void,
): Response | undefined {
  const status = res.statusCode ?? 502;
  if (status < 200 || status > 599) return undefined;
  const connection = namedInConnection(typeof res.headers.connection === "string" ? res.headers.connection : undefined);
  const headers = new Headers();
  try {
    for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
      const name = res.rawHeaders[i] as string;
      const value = res.rawHeaders[i + 1] as string;
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || connection.has(lower)) continue;
      if (f.protectCache && ["cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control"].includes(lower)) continue;
      // Headers a proxy in front of us (nginx, NPM) acts on: they must never be the tenant's to set.
      if (lower.startsWith("x-accel-") || lower === "x-sendfile" || lower === "x-lighttpd-send-file") continue;
      if (lower === "set-cookie") {
        if (!dropSetCookie(value, f.layout, f.customHost)) headers.append("Set-Cookie", value);
        continue;
      }
      if (f.surface === "preview" && lower === "x-robots-tag") continue;
      headers.append(name, value);
    }
  } catch {
    return undefined; // a header the Headers class refuses: treat as a bad gateway rather than guess
  }
  if (f.protectCache) headers.set("Cache-Control", "private, no-store");
  if (f.surface === "preview") headers.set("X-Robots-Tag", "noindex");
  const noBody = f.method === "HEAD" || status === 204 || status === 205 || status === 304;
  if (noBody) {
    res.resume();
    done();
    return new Response(null, { status, headers });
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      res.on("data", (chunk: Buffer) => {
        try {
          controller.enqueue(chunk);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) res.pause();
        } catch {
          res.destroy();
        }
      });
      res.on("end", () => {
        finish();
        try {
          controller.close();
        } catch {
          // already cancelled
        }
      });
      res.on("error", () => {
        finish();
        try {
          controller.error(new Error("upstream failed"));
        } catch {
          // already closed
        }
      });
      res.on("close", () => {
        // A close without `end` is a cut-off response: the client must see an error, not a short body.
        if (res.complete) return;
        finish();
        try {
          controller.error(new Error("upstream closed early"));
        } catch {
          // already closed
        }
      });
    },
    pull() {
      res.resume();
    },
    cancel() {
      res.destroy();
      finish();
    },
  });
  return new Response(stream, { status, headers });
}
