import { gzipSync } from "node:zlib";
import { Agent } from "node:http";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createPreviewAccessToken } from "./access";
import {
  createDynamicHosting,
  createPreviewGateway,
  createProductionGateway,
  dropSetCookie,
  previewHostname,
  projectSiteLabel,
  type DynamicHosting,
  type DynamicHostingOptions,
  type RouteLike,
} from "./index";

const PROJECT = "prj_11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT = "prj_22222222-2222-4222-8222-222222222222";
const PREVIEW = "a".repeat(32);
const DIGEST = "d".repeat(64);
const SITE_BASE = "sites.example.com";
const PREVIEW_BASE = "previews.example.com";
const SECRET = new Uint8Array(32).fill(7);
const SITE_HOST = `${projectSiteLabel(PROJECT)}.${SITE_BASE}`;
const PREVIEW_HOST = previewHostname(PREVIEW, PREVIEW_BASE);
const NOW = 1_800_000_000_000;

type Seen = { method: string; url: string; headers: Record<string, string>; body: string };

type Fixture = {
  upstream: ReturnType<typeof Bun.serve>;
  evil: ReturnType<typeof Bun.serve>;
  seen: Seen[];
  evilSeen: string[];
  calls: Array<{ kind: string; id: string }>;
  previewGenerations: number[];
  leases: { taken: number; released: number };
  /** What the fake supervisor answers; default: a ready instance at the upstream. */
  route: (target: { kind: string }) => RouteLike | { ok: false; reason: string };
  digest: { current: string };
  dynamic: DynamicHosting;
  site: ReturnType<typeof createProductionGateway>;
  preview: ReturnType<typeof createPreviewGateway>;
  handler: { fn: (request: Request) => Response | Promise<Response> };
};

let fx: Fixture;
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function bodyText(request: { readonly body: unknown; text(): Promise<string> }): Promise<string> {
  return request.body === null ? "" : await request.text();
}

function setup(over: Partial<DynamicHostingOptions> = {}, layout: "nested" | "flat" = "nested"): Fixture {
  const seen: Seen[] = [];
  const evilSeen: string[] = [];
  const handler: Fixture["handler"] = { fn: () => new Response("ok") };
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({ method: request.method, url: new URL(request.url).pathname + new URL(request.url).search, headers: Object.fromEntries(request.headers), body: await bodyText(request.clone()) });
      return handler.fn(request);
    },
  });
  const evil = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => (evilSeen.push(r.url), new Response("evil")) });
  servers.push(upstream, evil);
  const calls: Fixture["calls"] = [];
  const previewGenerations: number[] = [];
  const leases = { taken: 0, released: 0 };
  const digest = { current: DIGEST };
  const self: Partial<Fixture> = {};
  const router = {
    routeFor(target: { kind: string; projectId?: string; previewId?: string; previewGenerationId?: number }) {
      calls.push({ kind: target.kind, id: (target.projectId ?? target.previewId) as string });
      if (target.previewGenerationId !== undefined) previewGenerations.push(target.previewGenerationId);
      const custom = self.route?.(target);
      if (custom !== undefined) return custom as RouteLike;
      leases.taken += 1;
      let released = false;
      return { ok: true, endpoint: { host: "127.0.0.1", port: upstream.port }, liveDigest: DIGEST, instanceId: "rin_1", release: () => { if (!released) { released = true; leases.released += 1; } } } as RouteLike;
    },
  };
  const dynamic = createDynamicHosting({ router: router as never, runtimes: { get: () => ({}) }, ...over });
  const dynamicOnly = { current: dynamic };
  const releases = { current: (id: string) => (id === PROJECT ? { projectId: id, digest: digest.current, seq: 1, at: 1 } : undefined) };
  const site = createProductionGateway({ siteBaseDomain: SITE_BASE, layout, releases, artifacts: { lookup: async () => undefined, open: async () => { throw new Error("static path must not be used"); } }, dynamic: dynamicOnly.current, trustedProxies: new Set(["10.0.0.1"]) });
  const preview = createPreviewGateway({
    baseDomain: layout === "flat" ? SITE_BASE : PREVIEW_BASE,
    layout,
    secret: SECRET,
    previews: { resolve: (id: string) => (id === PREVIEW || id === "review-app" ? { generationId: 1, projectId: PROJECT, digest: DIGEST, expiresAt: NOW + 3_600_000, slug: id === "review-app" ? "review-app" : null } : undefined), verifyAccessCode: () => undefined },
    artifacts: { lookup: async () => undefined, open: async () => { throw new Error("static path must not be used"); } },
    dynamic,
    now: () => NOW,
    trustedProxies: new Set(["10.0.0.1"]),
  });
  const result = Object.assign(self, { upstream, evil, seen, evilSeen, calls, previewGenerations, leases, route: self.route ?? (() => undefined as never), digest, dynamic, site, preview, handler }) as Fixture;
  return result;
}

beforeEach(() => {
  fx = setup();
  fx.route = () => undefined as never;
});
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const siteReq = (path = "/", init: RequestInit = {}, peerIp = "198.51.100.7") =>
  fx.site.fetch(new Request(`https://${SITE_HOST}${path}`, init), { requestIP: () => ({ address: peerIp }) });

const cookieOf = () => `__Host-mf_preview=${createPreviewAccessToken({ secret: SECRET, previewId: PREVIEW, expiresAt: NOW + 600_000 }).replace(/^/, "")}`;

async function previewCookie(previewId = PREVIEW): Promise<string> {
  const token = createPreviewAccessToken({
    secret: SECRET,
    previewId,
    expiresAt: NOW + 600_000,
    ...(previewId === PREVIEW ? {} : { binding: { generationId: 1, projectId: PROJECT, digest: DIGEST } }),
  });
  const exchange = await fx.preview.fetch(new Request(`https://${previewHostname(previewId, PREVIEW_BASE)}/?mf_token=${token}`));
  expect(exchange.status).toBe(303);
  return (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
}
const previewReq = async (path = "/", init: RequestInit = {}) => {
  const cookie = await previewCookie();
  const headers = new Headers(init.headers);
  headers.set("cookie", [cookie, headers.get("cookie")].filter(Boolean).join("; "));
  return fx.preview.fetch(new Request(`https://${PREVIEW_HOST}${path}`, { ...init, headers }), { requestIP: () => ({ address: "198.51.100.8" }) });
};

describe("routing", () => {
  test("a dynamic site is proxied: status, headers and body pass, the path and query reach the app, the lease is released", async () => {
    fx.handler.fn = () => new Response("hello from the app", { status: 201, headers: { "x-app": "1", "content-type": "text/plain" } });
    const response = await siteReq("/some/page?x=1&y=%20z");
    expect([response.status, await response.text(), response.headers.get("x-app")]).toEqual([201, "hello from the app", "1"]);
    expect(fx.seen[0]).toMatchObject({ method: "GET", url: "/some/page?x=1&y=%20z" });
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
    expect(fx.calls).toEqual([{ kind: "site", id: PROJECT }]);
  });

  test("a dynamic preview is proxied only with the preview cookie, adds noindex, and routes by preview id", async () => {
    expect((await fx.preview.fetch(new Request(`https://${PREVIEW_HOST}/`))).status).toBe(404); // no token, no cookie: the usual empty 404
    fx.handler.fn = () => new Response("preview app", { headers: { "x-robots-tag": "all" } });
    const response = await previewReq("/p");
    expect(await response.text()).toBe("preview app");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(fx.calls.at(-1)).toEqual({ kind: "preview", id: PREVIEW });
    expect(fx.previewGenerations).toEqual([1]);
    expect(fx.leases.released).toBe(fx.leases.taken);
  });

  test("a static artifact (no artifact_runtimes row) is not proxied", async () => {
    const dynamic = createDynamicHosting({ router: { routeFor: () => { throw new Error("must not be asked"); } }, runtimes: { get: () => undefined } });
    const gateway = createProductionGateway({
      siteBaseDomain: SITE_BASE,
      releases: { current: () => ({ projectId: PROJECT, digest: DIGEST, seq: 1, at: 1 }) },
      artifacts: { lookup: async () => undefined, open: async () => { throw new Error("x"); } },
      dynamic,
    });
    const response = await gateway.fetch(new Request(`https://${SITE_HOST}/`));
    expect(response.status).toBe(404); // the static path (artifact not found), not the proxy
    expect((await gateway.fetch(new Request(`https://${SITE_HOST}/`, { method: "POST", body: "x" }))).status).toBe(405); // static keeps GET and HEAD only
  });

  test("the dynamic answer is cached per digest; a missing row is asked again", async () => {
    let asked = 0;
    const dynamic = createDynamicHosting({ router: { routeFor: () => ({ ok: false, reason: "failed" }) }, runtimes: { get: () => (asked++, asked >= 2 ? {} : undefined) } });
    expect(dynamic.isDynamic(PROJECT, DIGEST)).toBe(false);
    expect(dynamic.isDynamic(PROJECT, DIGEST)).toBe(true);
    expect(dynamic.isDynamic(PROJECT, DIGEST)).toBe(true);
    expect(asked).toBe(2);
  });

  test("/api/auth* and /.manyforge/* stay reserved and never reach the app", async () => {
    for (const path of ["/api/auth", "/api/auth/get-session", "/api/%61uth/x", "/.manyforge/runtime.json", "/.manyforge/", "/%2emanyforge/runtime.json", "/%2Emanyforge"]) {
      const response = await siteReq(path);
      expect([path, [400, 404].includes(response.status)]).toEqual([path, true]);
    }
    expect(fx.seen).toEqual([]);
    expect(fx.leases.taken).toBe(0);
    // lookalikes are ordinary app paths
    await siteReq("/api/authx");
    await siteReq("/x/.manyforge/y");
    expect(fx.seen.map((s) => s.url)).toEqual(["/api/authx", "/x/.manyforge/y"]);
  });

  test("a path that is not a plain relative path is refused before the router is asked", async () => {
    // `new Request` would normalise dot segments, so the raw target is handed over as the server would see it.
    for (const path of ["/a/../b", "/a/%2e%2e/b", "/a/./b", "/a%2fb", "/a%5cb", "//x", "/a%00b", "/a b"]) {
      const fake = { method: "GET", url: `https://${SITE_HOST}${path}`, headers: new Headers(), body: null } as unknown as Request;
      const response = await fx.site.fetch(fake).catch(() => undefined);
      expect([path, response?.status ?? 400]).toEqual([path, 400]);
    }
    expect(fx.calls).toEqual([]);
  });
});

describe("methods", () => {
  test.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("%s is proxied with its body", async (method) => {
    fx.handler.fn = () => new Response("done");
    const response = await siteReq("/api/things", { method, ...(method === "OPTIONS" ? {} : { body: `body-of-${method}` }), headers: { "content-type": "text/plain" } });
    expect(response.status).toBe(200);
    expect(fx.seen[0]).toMatchObject({ method, body: method === "OPTIONS" ? "" : `body-of-${method}` });
  });

  test("HEAD is proxied without a body", async () => {
    fx.handler.fn = () => new Response("ignored", { headers: { "x-head": "yes" } });
    const response = await siteReq("/", { method: "HEAD" });
    expect([response.status, await response.text(), response.headers.get("x-head")]).toEqual([200, "", "yes"]);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
  });

  test("CONNECT, TRACE and other methods are 405 and never reach the app", async () => {
    for (const method of ["CONNECT", "TRACE", "PROPFIND", "LINK"]) {
      const fake = { method, url: `https://${SITE_HOST}/`, headers: new Headers(), body: null } as unknown as Request;
      const response = await fx.site.fetch(fake);
      expect([method, response.status, response.headers.get("allow")]).toEqual([method, 405, "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"]);
    }
    expect(fx.seen).toEqual([]);
    expect(fx.leases.taken).toBe(0);
  });

  test("any request with Upgrade is 501 websocket_unsupported", async () => {
    for (const value of ["websocket", "WebSocket", "h2c", "anything"]) {
      const response = await siteReq("/ws", { headers: { upgrade: value, connection: "Upgrade" } });
      expect([response.status, await response.text()]).toEqual([501, "websocket_unsupported"]);
    }
    expect(fx.seen).toEqual([]);
    expect(fx.leases.taken).toBe(0);
  });
});

describe("request headers", () => {
  test("hop-by-hop headers and those named in Connection are dropped, Authorization is kept", async () => {
    await siteReq("/", {
      headers: {
        connection: "keep-alive, x-secret-hop",
        "keep-alive": "timeout=5",
        "x-secret-hop": "gone",
        te: "trailers",
        trailer: "x",
        "proxy-authorization": "Basic zzz",
        authorization: "Bearer tenant-visible",
        "x-keep": "kept",
        accept: "text/html",
      },
    });
    const h = fx.seen[0]!.headers;
    for (const name of ["keep-alive", "x-secret-hop", "te", "trailer", "proxy-authorization"]) expect(h[name]).toBeUndefined();
    expect(h.authorization).toBe("Bearer tenant-visible");
    expect(h["x-keep"]).toBe("kept");
    expect(h.accept).toBe("text/html");
  });

  test("client-supplied forwarding and identity headers are replaced by the gateway's own", async () => {
    await siteReq("/", {
      headers: {
        forwarded: "for=6.6.6.6;host=evil.example",
        "x-forwarded-for": "6.6.6.6, 7.7.7.7",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "http",
        "x-forwarded-port": "1",
        "x-real-ip": "6.6.6.6",
        "cf-connecting-ip": "6.6.6.6",
        "true-client-ip": "6.6.6.6",
        "x-manyforge-client-ip": "6.6.6.6",
        "x-manyforge-anything": "1",
        host: "evil.example",
      },
    });
    const h = fx.seen[0]!.headers;
    expect(h.host).toBe(SITE_HOST);
    expect(h["x-forwarded-host"]).toBe(SITE_HOST);
    expect(h["x-forwarded-proto"]).toBe("https");
    expect(h["x-forwarded-for"]).toBe("198.51.100.7"); // the connection's peer, not a client claim
    for (const name of ["forwarded", "x-forwarded-port", "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-manyforge-client-ip", "x-manyforge-anything"]) expect(h[name]).toBeUndefined();
  });

  test("behind a trusted proxy the single client IP is the rightmost entry that is not a trusted proxy", async () => {
    await siteReq("/", { headers: { "x-forwarded-for": "203.0.113.9, 6.6.6.6, 10.0.0.1" } }, "10.0.0.1");
    expect(fx.seen[0]!.headers["x-forwarded-for"]).toBe("6.6.6.6"); // rightmost untrusted: what the proxy saw
    await siteReq("/", { headers: { "x-forwarded-for": "garbage" } }, "10.0.0.1");
    expect(fx.seen[1]!.headers["x-forwarded-for"]).toBe("10.0.0.1");
  });

  test("the preview access cookie never reaches the app; other cookies do", async () => {
    await previewReq("/", { headers: { cookie: "session=abc; theme=dark" } });
    const cookie = fx.seen.at(-1)!.headers.cookie!;
    expect(cookie).not.toContain("__Host-mf_preview");
    expect(cookie).toContain("session=abc");
    expect(cookie).toContain("theme=dark");
    await siteReq("/", { headers: { cookie: "__Host-mf_preview=zzz" } });
    expect(fx.seen.at(-1)!.headers.cookie).toBeUndefined();
  });
});

describe("SSR identity (ADR 0014 B6)", () => {
  const USER = { userId: "u1", email: "a@example.com", name: "Ada", emailVerified: true, sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" };
  const encodedUser = Buffer.from(JSON.stringify(USER), "utf8").toString("base64url");
  const resolver = (state: string) => async () => (state === "authenticated" ? { state: "authenticated" as const, user: USER } : { state: state as "anonymous" | "unavailable" | "disabled" });

  test("an authenticated session adds the state and the base64url user", async () => {
    fx = setup({ resolveSession: resolver("authenticated") as never });
    fx.route = () => undefined as never;
    await siteReq("/");
    expect(fx.seen[0]!.headers["x-manyforge-auth-state"]).toBe("authenticated");
    expect(fx.seen[0]!.headers["x-manyforge-auth-user"]).toBe(encodedUser);
  });

  test("a slug preview host resolves SSR identity for that preview", async () => {
    const slug = "review-app";
    const calls: Array<{ projectId: string; surface: string }> = [];
    fx = setup({ resolveSession: async (projectId: string, _cookie: string | null, surface: "site" | "preview") => {
      calls.push({ projectId, surface });
      return { state: "authenticated" as const, user: USER };
    } });
    fx.route = () => undefined as never;
    const cookie = await previewCookie(slug);
    const host = previewHostname(slug, PREVIEW_BASE);
    const response = await fx.preview.fetch(new Request(`https://${host}/`, { headers: { cookie } }), { requestIP: () => ({ address: "198.51.100.8" }) });
    expect(response.status).toBe(200);
    expect(calls).toEqual([{ projectId: PROJECT, surface: "preview" }]);
    expect(fx.calls.at(-1)).toEqual({ kind: "preview", id: slug });
    expect(fx.seen.at(-1)?.headers["x-manyforge-auth-state"]).toBe("authenticated");
    expect(fx.seen.at(-1)?.headers["x-manyforge-auth-user"]).toBe(encodedUser);
  });

  test("anonymous, unavailable and disabled sessions set only the state header", async () => {
    for (const state of ["anonymous", "unavailable", "disabled"] as const) {
      fx = setup({ resolveSession: resolver(state) as never });
      fx.route = () => undefined as never;
      await siteReq("/");
      expect(fx.seen[0]!.headers["x-manyforge-auth-state"]).toBe(state);
      expect(fx.seen[0]!.headers["x-manyforge-auth-user"]).toBeUndefined();
    }
  });

  test("without a resolver (auth off) the app sees disabled", async () => {
    await siteReq("/");
    expect(fx.seen[0]!.headers["x-manyforge-auth-state"]).toBe("disabled");
    expect(fx.seen[0]!.headers["x-manyforge-auth-user"]).toBeUndefined();
  });

  test("the resolver receives the project id, the cookie header and the surface", async () => {
    const calls: Array<{ projectId: string; cookie: string | null; surface: string }> = [];
    fx = setup({
      resolveSession: async (projectId: string, cookieHeader: string | null, surface: "site" | "preview") => {
        calls.push({ projectId, cookie: cookieHeader, surface });
        return { state: "anonymous" as const };
      },
    });
    fx.route = () => undefined as never;
    await siteReq("/", { headers: { cookie: "__Host-mf_auth.session_token=abc" } });
    expect(calls).toEqual([{ projectId: PROJECT, cookie: "__Host-mf_auth.session_token=abc", surface: "site" }]);
  });

  test("the auth session cookies never reach the app; a client's x-manyforge-auth-state is stripped", async () => {
    fx = setup({ resolveSession: resolver("authenticated") as never });
    fx.route = () => undefined as never;
    await siteReq("/", { headers: { cookie: "__Host-mf_auth.session_token=abc; app=1", "x-manyforge-auth-state": "spoofed", "x-manyforge-auth-user": "spoofed" } });
    const cookie = fx.seen[0]!.headers.cookie!;
    expect(cookie).not.toContain("__Host-mf_auth");
    expect(cookie).toContain("app=1");
    expect(fx.seen[0]!.headers["x-manyforge-auth-state"]).toBe("authenticated"); // the gateway's, not the client's
  });
});

describe("response headers", () => {
  test.each(["authenticated", "anonymous", "unavailable"] as const)(
    "a %s site response cannot be shared-cached",
    async (state) => {
      fx = setup({
        resolveSession: async () =>
          state === "authenticated"
            ? { state, user: { userId: "u1", email: "a@example.com", name: "Ada", emailVerified: true, sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" } }
            : { state },
      });
      fx.route = () => undefined as never;
      fx.handler.fn = () =>
        new Response("personalized", {
          headers: {
            "cache-control": "public, max-age=90",
            "cdn-cache-control": "public, max-age=120",
            "cloudflare-cdn-cache-control": "public, max-age=120",
            "surrogate-control": "max-age=120",
          },
        });

      const response = await siteReq("/");

      expect(response.headers.get("cache-control")).toBe("private, no-store");
      for (const name of ["cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control"]) {
        expect(response.headers.get(name)).toBeNull();
      }
    },
  );

  test("an authenticated slug preview is not shared-cacheable and remains noindex", async () => {
    fx = setup({
      resolveSession: async () => ({ state: "authenticated", user: { userId: "u1", email: "a@example.com", name: "Ada", emailVerified: true, sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" } }),
    });
    fx.route = () => undefined as never;
    fx.handler.fn = () => new Response("personalized", { headers: { "cache-control": "public, max-age=90", "cdn-cache-control": "public, max-age=120" } });
    const cookie = await previewCookie("review-app");
    const response = await fx.preview.fetch(
      new Request(`https://${previewHostname("review-app", PREVIEW_BASE)}/`, { headers: { cookie } }),
      { requestIP: () => ({ address: "198.51.100.8" }) },
    );

    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cdn-cache-control")).toBeNull();
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  test("an auth-enabled custom host response cannot be shared-cached", async () => {
    fx = setup({
      resolveSession: async () => ({ state: "unavailable" }),
    });
    fx.route = () => undefined as never;
    fx.handler.fn = () =>
      new Response("unpersonalized-or-personalized", {
        headers: { "cache-control": "public, max-age=90", "cloudflare-cdn-cache-control": "public, max-age=120", "surrogate-control": "max-age=120" },
      });
    const gateway = createProductionGateway({
      siteBaseDomain: SITE_BASE,
      releases: { current: (id: string) => (id === PROJECT ? { projectId: id, digest: fx.digest.current, seq: 1, at: 1 } : undefined) },
      artifacts: { lookup: async () => undefined, open: async () => { throw new Error("static path must not be used"); } },
      dynamic: fx.dynamic,
      resolveProject: (authority) => (authority === "www.cliente.com.br" ? PROJECT : undefined),
    });

    const response = await gateway.fetch(new Request("https://www.cliente.com.br/"));

    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
    expect(response.headers.get("surrogate-control")).toBeNull();
  });

  test("auth disabled without a resolver preserves upstream cache headers", async () => {
    fx.handler.fn = () =>
      new Response("public", { headers: { "cache-control": "public, max-age=90", "cdn-cache-control": "public, max-age=120" } });

    const response = await siteReq("/");

    expect(response.headers.get("cache-control")).toBe("public, max-age=90");
    expect(response.headers.get("cdn-cache-control")).toBe("public, max-age=120");
  });

  test("an explicitly disabled auth state preserves upstream cache headers", async () => {
    fx = setup({ resolveSession: async () => ({ state: "disabled" }) });
    fx.route = () => undefined as never;
    fx.handler.fn = () =>
      new Response("public", { headers: { "cache-control": "public, max-age=90", "cdn-cache-control": "public, max-age=120" } });

    const response = await siteReq("/");

    expect(response.headers.get("cache-control")).toBe("public, max-age=90");
    expect(response.headers.get("cdn-cache-control")).toBe("public, max-age=120");
  });

  test("hop-by-hop headers are dropped, redirects are passed and not followed, encodings are not decoded", async () => {
    const gz = gzipSync("compressed body");
    fx.handler.fn = (request) =>
      new URL(request.url).pathname === "/redirect"
        ? new Response(null, { status: 302, headers: { location: "https://elsewhere.example/x" } })
        : new Response(gz, { headers: { "content-encoding": "gzip", "content-type": "text/plain", "keep-alive": "timeout=5", "proxy-authenticate": "x" } });
    const redirect = await siteReq("/redirect");
    expect([redirect.status, redirect.headers.get("location")]).toEqual([302, "https://elsewhere.example/x"]);
    expect(fx.seen).toHaveLength(1); // not followed
    const encoded = await siteReq("/gz", { headers: { "accept-encoding": "gzip" } });
    expect(encoded.headers.get("content-encoding")).toBe("gzip");
    expect(encoded.headers.get("keep-alive")).toBeNull();
    expect(new Uint8Array(await encoded.arrayBuffer())).toEqual(new Uint8Array(gz));
  });

  test("Set-Cookie of the preview and auth cookies is dropped; other cookies pass (nested layout keeps Domain)", async () => {
    fx.handler.fn = () => {
      const headers = new Headers();
      headers.append("set-cookie", "__Host-mf_preview=evil; Path=/; Secure");
      headers.append("set-cookie", "__Host-mf_auth.session=evil; Path=/; Secure");
      headers.append("set-cookie", "__Host-mf_auth.x=evil");
      headers.append("set-cookie", "__Secure-mf_auth.legacy=evil"); // the name auth cookies had before they became __Host-
      headers.append("set-cookie", "app=1; Path=/; HttpOnly");
      headers.append("set-cookie", "shared=2; Domain=sites.example.com");
      return new Response("c", { headers });
    };
    const response = await siteReq("/");
    expect(response.headers.getSetCookie()).toEqual(["app=1; Path=/; HttpOnly", "shared=2; Domain=sites.example.com"]);
  });

  test("in the flat layout a Set-Cookie with a Domain attribute is dropped, in any spelling", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({}, "flat");
    fx.handler.fn = () => {
      const headers = new Headers();
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Domain=example.com");
      headers.append("set-cookie", "c=3; path=/; DOMAIN=.example.com; Secure");
      headers.append("set-cookie", "d=4; domain =example.com");
      headers.append("set-cookie", "e=5; Max-Age=60; HttpOnly");
      return new Response("c", { headers });
    };
    const response = await fx.site.fetch(new Request(`https://${SITE_HOST}/`));
    expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "e=5; Max-Age=60; HttpOnly"]);
  });
});

describe("bodies", () => {
  test("the request body is capped: a declared length over the cap is 413 before the app is asked, a streamed one is cut off", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ maxRequestBytes: 1000 });
    const declared = await siteReq("/", { method: "POST", body: "x".repeat(1001), headers: { "content-length": "1001" } });
    expect(declared.status).toBe(413);
    expect(fx.leases.taken).toBe(0); // refused before routing
    const atLimit = await siteReq("/", { method: "POST", body: "y".repeat(1000) });
    expect(atLimit.status).toBe(200);
    expect(fx.seen.at(-1)!.body).toHaveLength(1000);

    // no Content-Length: a chunked stream that exceeds the cap
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(300).fill(122));
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { const next = chunks.shift(); if (next) controller.enqueue(next); else controller.close(); } });
    const request = new Request(`https://${SITE_HOST}/`, { method: "POST", body: stream, duplex: "half" } as RequestInit);
    request.headers.delete("content-length");
    const streamed = await fx.site.fetch(request);
    expect(streamed.status).toBe(413);
    expect(fx.leases.released).toBe(fx.leases.taken);
    expect(fx.seen.at(-1)!.body.length).toBeLessThanOrEqual(1000);
  });

  test("a malformed Content-Length is 400", async () => {
    const fake = { method: "POST", url: `https://${SITE_HOST}/`, headers: new Headers({ "content-length": "12abc" }), body: null } as unknown as Request;
    expect((await fx.site.fetch(fake)).status).toBe(400);
  });

  test("a large response streams (not buffered): the first chunk arrives while the app is still writing, and the lease is held until the end", async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    fx.handler.fn = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("data: one\n\n"));
            await gate;
            controller.enqueue(new TextEncoder().encode("data: two\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const response = await siteReq("/events");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: one\n\n");
    expect(fx.leases).toEqual({ taken: 1, released: 0 }); // the lease is held while the stream is open
    resume();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(rest).toBe("data: two\n\n");
    await Bun.sleep(20);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
  });

  test("a client that goes away releases the lease and closes the upstream connection", async () => {
    let upstreamClosed = false;
    fx.handler.fn = (request) => {
      request.signal.addEventListener("abort", () => (upstreamClosed = true));
      return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("x")); }, cancel() { upstreamClosed = true; } }));
    };
    const response = await siteReq("/");
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await Bun.sleep(100);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
    expect(upstreamClosed).toBe(true);
  });

  test("an upstream that dies mid-response gives the client an error, not a short body; the lease is released once", async () => {
    const raw = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n7\r\npartial\r\n");
        setTimeout(() => socket.destroy(), 30);
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
    try {
      fx.route = () => {
        fx.leases.taken += 1;
        return { ok: true, endpoint: { host: "127.0.0.1", port: (raw.address() as { port: number }).port }, liveDigest: DIGEST, instanceId: "rin_raw", release: () => void fx.leases.released++ } as never;
      };
      const response = await siteReq("/");
      await expect(response.text()).rejects.toThrow();
      await Bun.sleep(20);
      expect(fx.leases).toEqual({ taken: 1, released: 1 });
    } finally {
      raw.close();
    }
  });

  test("204 and 304 carry no body and release at once", async () => {
    fx.handler.fn = () => new Response(null, { status: 204 });
    expect((await siteReq("/")).status).toBe(204);
    fx.handler.fn = () => new Response(null, { status: 304 });
    expect((await siteReq("/")).status).toBe(304);
    expect(fx.leases).toEqual({ taken: 2, released: 2 });
  });
});

describe("timeouts", () => {
  test("no response headers within the limit is 504; the lease is released", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ headersTimeoutMs: 150 });
    fx.handler.fn = async () => {
      await Bun.sleep(1000);
      return new Response("late");
    };
    const response = await siteReq("/");
    expect(response.status).toBe(504);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
  });

  test("a connection that never completes is 502 after the connect limit", async () => {
    class Blackhole extends Agent {
      override createConnection() {
        return Object.assign(new PassThrough(), { connecting: true });
      }
    }
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ connectTimeoutMs: 100, headersTimeoutMs: 5000, agent: new Blackhole() });
    const started = Date.now();
    const response = await siteReq("/");
    expect(response.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
  });

  test("a refused connection is 502", async () => {
    fx.route = () => ({ ok: true, endpoint: { host: "127.0.0.1", port: 1 }, liveDigest: DIGEST, instanceId: "rin_x", release: () => void fx.leases.released++ }) as never;
    expect((await siteReq("/")).status).toBe(502);
    expect(fx.leases.released).toBe(1);
  });

  test("the total deadline cuts a response that never ends", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ totalTimeoutMs: 300 });
    fx.handler.fn = () => new Response(new ReadableStream<Uint8Array>({ async start(c) { for (;;) { c.enqueue(new TextEncoder().encode("tick\n")); await Bun.sleep(50); } } }));
    const response = await siteReq("/");
    expect(response.status).toBe(200);
    const started = Date.now();
    await expect(response.text()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3000);
    await Bun.sleep(30);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
  });

  test("the per-request server timeout is raised to 120 s for proxied requests only", async () => {
    const calls: number[] = [];
    await fx.site.fetch(new Request(`https://${SITE_HOST}/`), { requestIP: () => null, timeout: (_r, seconds) => calls.push(seconds) });
    expect(calls).toEqual([120]);
    await fx.site.fetch(new Request(`https://${SITE_HOST}/api/auth/x`), { requestIP: () => null, timeout: (_r, seconds) => calls.push(seconds) });
    expect(calls).toEqual([120]); // the auth path is not proxied
  });
});

describe("the route and the release must agree", () => {
  test("a different liveDigest than the pointer is a 503 no-store with Retry-After 5, and the lease is released", async () => {
    fx.digest.current = "e".repeat(64); // the pointer moved; the supervisor still routes to the old release
    const response = await siteReq("/");
    expect([response.status, response.headers.get("cache-control"), response.headers.get("retry-after")]).toEqual([503, "no-store", "5"]);
    expect(fx.seen).toEqual([]);
    expect(fx.leases).toEqual({ taken: 1, released: 1 });
  });

  test("a preview whose instance runs another digest is the same", async () => {
    fx.route = () => ({ ok: true, endpoint: { host: "127.0.0.1", port: fx.upstream.port }, liveDigest: "f".repeat(64), instanceId: "rin_2", release: () => void fx.leases.released++ }) as never;
    const response = await previewReq("/");
    expect([response.status, response.headers.get("retry-after")]).toEqual([503, "5"]);
    expect(fx.seen).toEqual([]);
  });
});

describe("only loopback", () => {
  test.each(["10.0.0.5", "192.168.1.1", "0.0.0.0", "169.254.169.254", "8.8.8.8", "evil.example", "localhost", "::", "::ffff:127.0.0.1", "128.0.0.1", ""])("an endpoint at %p is refused (502) and nothing is dialled", async (host) => {
    fx.route = () => ({ ok: true, endpoint: { host, port: fx.upstream.port }, liveDigest: DIGEST, instanceId: "rin_3", release: () => void fx.leases.released++ }) as never;
    const response = await siteReq("/");
    expect([host, response.status]).toEqual([host, 502]);
    expect(fx.seen).toEqual([]);
    expect(fx.leases.released).toBe(1);
  });

  test.each([0, -1, 70000, 1.5, NaN])("an endpoint with port %p is refused", async (port) => {
    fx.route = () => ({ ok: true, endpoint: { host: "127.0.0.1", port }, liveDigest: DIGEST, instanceId: "rin_4", release: () => void fx.leases.released++ }) as never;
    expect((await siteReq("/")).status).toBe(502);
  });

  test("any 127.x.x.x address is accepted", async () => {
    const second = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("second") });
    servers.push(second);
    fx.route = () => ({ ok: true, endpoint: { host: "127.0.0.2", port: second.port }, liveDigest: DIGEST, instanceId: "rin_5", release: () => void fx.leases.released++ }) as never;
    const response = await siteReq("/");
    expect([response.status, await response.text()]).toEqual([200, "second"]);
  });
});

describe("unavailable instances", () => {
  const reasonResponse = async (reason: string, preview = false) => {
    fx.route = () => ({ ok: false, reason }) as never;
    return preview ? previewReq("/") : siteReq("/");
  };

  test("a paused preview is a 503 with a short HTML page, no cache, noindex", async () => {
    const response = await reasonResponse("paused", true);
    expect([response.status, response.headers.get("content-type"), response.headers.get("cache-control"), response.headers.get("x-robots-tag")]).toEqual([503, "text/html; charset=utf-8", "no-store", "noindex"]);
    const text = await response.text();
    expect(text).toContain("Preview paused");
    expect(text.length).toBeLessThan(1000);
    expect(text).not.toContain(PROJECT);
  });

  test("failed production is 503 without Retry-After; starting and restarting are 503 with it; unknown is 404", async () => {
    const failed = await reasonResponse("failed");
    expect([failed.status, failed.headers.get("retry-after")]).toEqual([503, null]);
    for (const reason of ["starting", "restarting", "unavailable", "not_dynamic"]) {
      const response = await reasonResponse(reason);
      expect([reason, response.status, response.headers.get("retry-after"), response.headers.get("cache-control")]).toEqual([reason, 503, "5", "no-store"]);
    }
    expect((await reasonResponse("unknown")).status).toBe(404);
    expect(fx.seen).toEqual([]);
  });

  test("no release yet is the usual 404", async () => {
    const response = await fx.site.fetch(new Request(`https://${projectSiteLabel(OTHER_PROJECT)}.${SITE_BASE}/`));
    expect(response.status).toBe(404);
  });
});

describe("concurrency", () => {
  test("at most N requests in flight per instance, the rest are 503, and capacity returns when they finish", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ maxInflightPerInstance: 3, maxInflightTotal: 100 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fx.handler.fn = async () => (await gate, new Response("late"));
    const held = Array.from({ length: 3 }, () => siteReq("/"));
    await Bun.sleep(100);
    expect(fx.dynamic.inflight()).toBe(3);
    const refused = await siteReq("/");
    expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "5"]);
    release();
    expect((await Promise.all(held)).map((r) => r.status)).toEqual([200, 200, 200]);
    for (const r of await Promise.all(held)) void r;
    await Bun.sleep(50);
    expect(fx.dynamic.inflight()).toBe(0);
    expect((await siteReq("/")).status).toBe(200);
    expect(fx.leases.released).toBe(fx.leases.taken);
  });

  test("a global bound across instances", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ maxInflightPerInstance: 100, maxInflightTotal: 2 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fx.handler.fn = async () => (await gate, new Response("late"));
    const held = [siteReq("/"), previewReq("/")];
    await Bun.sleep(100);
    expect((await siteReq("/")).status).toBe(503);
    release();
    await Promise.all(held);
  });

  test("the defaults are 64 per instance and 512 in total", async () => {
    const { MAX_INFLIGHT_PER_INSTANCE, MAX_INFLIGHT_TOTAL } = await import("./index");
    expect([MAX_INFLIGHT_PER_INSTANCE, MAX_INFLIGHT_TOTAL]).toEqual([64, 512]);
  });
});

describe("the upstream never comes from the request (fuzz)", () => {
  test("whatever the request says, the app is reached only at the router's endpoint, with ids taken from the host label only", async () => {
    const targets = [
      `https://${SITE_HOST}`,
      `https://${SITE_HOST}:8443`,
      `https://${SITE_HOST.toUpperCase()}`,
    ];
    const evilPort = fx.evil.port;
    const evilNames = [`127.0.0.1:${evilPort}`, `localhost:${evilPort}`, `evil.example:${evilPort}`, `[::1]:${evilPort}`, `10.0.0.1:${evilPort}`, "169.254.169.254"];
    let seed = 99;
    const rand = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const pathParts = ["a", "b", "..", ".", "%2e%2e", "%2f", "%5c", "x y", "@evil.example", "http:", "", "api", "auth", ".manyforge", "%00", "é", "?", "#"];
    let proxied = 0;
    for (let i = 0; i < 400; i++) {
      const evil = pick(evilNames);
      const headers = new Headers();
      for (const name of ["x-forwarded-host", "x-forwarded-for", "forwarded", "x-real-ip", "x-original-url", "x-rewrite-url", "x-host", "x-manyforge-upstream", "x-manyforge-project", "x-upstream", "x-forwarded-server", "destination", "referer", "origin"]) {
        if (rand() < 0.6) headers.set(name, rand() < 0.5 ? evil : `http://${evil}/${pick(pathParts)}`);
      }
      if (rand() < 0.3) headers.set("host", evil);
      let path = "/" + Array.from({ length: Math.floor(rand() * 4) }, () => pick(pathParts)).join("/");
      if (rand() < 0.2) path = `//${evil}${path}`;
      if (rand() < 0.2) path = `http://${evil}${path}`;
      if (rand() < 0.2) path += `?u=http://${evil}&host=${evil}`;
      let request: Request;
      try {
        request = new Request(`${pick(targets)}${path}`, { headers, method: pick(["GET", "POST", "DELETE"]) as string, ...(rand() < 0.3 ? { body: "b" } : {}) } as RequestInit);
      } catch {
        continue; // not a representable request
      }
      if (request.method === "GET" && request.body !== null) continue;
      const response = await fx.site.fetch(request).catch(() => undefined);
      expect(response).toBeDefined();
      if ((response as Response).status === 200) proxied++;
      await (response as Response).arrayBuffer().catch(() => undefined);
    }
    expect(proxied).toBeGreaterThan(20); // the fuzz really exercised the proxy
    expect(fx.evilSeen).toEqual([]); // the other loopback server was never contacted
    expect(fx.calls.every((call) => call.kind === "site" && call.id === PROJECT)).toBe(true);
    // every request that reached the app reached it at the one endpoint, with the gateway's own Host
    for (const seen of fx.seen) {
      expect(seen.headers.host).toBe(seen.headers["x-forwarded-host"]);
      expect(seen.headers.host?.toLowerCase().startsWith(projectSiteLabel(PROJECT) as string)).toBe(true);
      for (const name of ["x-forwarded-server", "x-real-ip", "forwarded"]) expect(seen.headers[name]).toBeUndefined();
    }
    expect(fx.leases.released).toBe(fx.leases.taken);
  });

  test("a request for another project's host asks the router about that project only", async () => {
    await fx.site.fetch(new Request(`https://${projectSiteLabel(OTHER_PROJECT)}.${SITE_BASE}/`));
    expect(fx.calls).toEqual([]); // no release for it: the router is not asked at all
  });
});

describe("Content-Length is never the client's word (audit L1)", () => {
  const streamOf = (text: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
  const fake = (method: string, headers: Record<string, string>, body: ReadableStream<Uint8Array> | null) =>
    ({ method, url: `https://${SITE_HOST}/x`, headers: new Headers(headers), body }) as unknown as Request;

  test("a lying Content-Length (shorter than the body) is not forwarded as it is: the app never sees a length that is not its body", async () => {
    const response = await fx.site.fetch(fake("POST", { "content-length": "5" }, streamOf("0123456789")));
    // Either the body was cut off and refused, or it was sent whole and chunked: never 5 declared with 10 sent
    const seen = fx.seen.at(-1);
    if (seen !== undefined) {
      const declared = seen.headers["content-length"];
      expect(declared === undefined || Number(declared) === seen.body.length).toBe(true);
      if (declared !== undefined) expect(seen.body).toBe("0123456789".slice(0, Number(declared)));
    }
    expect([200, 400, 502]).toContain(response.status);
  });

  test("a Content-Length longer than the body (it never completes) is not forwarded as declared", async () => {
    const response = await fx.site.fetch(fake("POST", { "content-length": "1000" }, streamOf("short")));
    const seen = fx.seen.at(-1);
    if (seen !== undefined && seen.headers["content-length"] !== undefined) expect(Number(seen.headers["content-length"])).toBe(seen.body.length);
    expect([200, 400, 502]).toContain(response.status);
  });

  test("an honest body is forwarded whole, with the exact length or chunked", async () => {
    const response = await siteReq("/", { method: "POST", body: "exactly twelve", headers: { "content-type": "text/plain" } });
    expect(response.status).toBe(200);
    const seen = fx.seen.at(-1)!;
    expect(seen.body).toBe("exactly twelve");
    expect(seen.headers["content-length"] === undefined || seen.headers["content-length"] === "14").toBe(true);
  });

  test("a length is never sent without a body (GET, HEAD, DELETE or a bodiless POST that claims one)", async () => {
    for (const method of ["GET", "HEAD", "DELETE", "POST"]) {
      await fx.site.fetch(fake(method, { "content-length": "7" }, null));
      const seen = fx.seen.at(-1)!;
      expect(seen.headers["content-length"] === undefined || seen.headers["content-length"] === "0").toBe(true);
    }
  });
});

describe("tenant response headers that a proxy in front would act on (audit L2)", () => {
  test("X-Accel-*, X-Sendfile and friends are stripped", async () => {
    fx.handler.fn = () =>
      new Response("body", {
        headers: {
          "x-accel-redirect": "/internal/etc/passwd",
          "x-accel-buffering": "no",
          "x-accel-limit-rate": "1",
          "x-sendfile": "/etc/passwd",
          "x-lighttpd-send-file": "/etc/passwd",
          "x-app-header": "kept",
        },
      });
    const response = await siteReq("/");
    expect(await response.text()).toBe("body");
    for (const name of ["x-accel-redirect", "x-accel-buffering", "x-accel-limit-rate", "x-sendfile", "x-lighttpd-send-file"]) expect([name, response.headers.get(name)]).toEqual([name, null]);
    expect(response.headers.get("x-app-header")).toBe("kept");
  });
});

describe("a client cannot take a whole instance's capacity (audit L5)", () => {
  test("at most N requests in flight per client address and instance, the rest 429 with Retry-After; another client is unaffected", async () => {
    for (const server of servers.splice(0)) server.stop(true);
    fx = setup({ maxInflightPerClient: 2, maxInflightPerInstance: 50, maxInflightTotal: 100 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fx.handler.fn = async () => (await gate, new Response("late"));
    const held = [siteReq("/", {}, "198.51.100.1"), siteReq("/", {}, "198.51.100.1")];
    await Bun.sleep(100);
    const refused = await siteReq("/", {}, "198.51.100.1");
    expect([refused.status, refused.headers.get("retry-after")]).toEqual([429, "5"]);
    const other = siteReq("/", {}, "198.51.100.2");
    await Bun.sleep(50);
    release();
    expect((await other).status).toBe(200);
    expect((await Promise.all(held)).map((r) => r.status)).toEqual([200, 200]);
    await Bun.sleep(50);
    expect((await siteReq("/", {}, "198.51.100.1")).status).toBe(200); // capacity returned
    expect(fx.leases.released).toBe(fx.leases.taken);
  });
});

describe("customer domains (issue #15)", () => {
  const CUSTOM = "www.cliente.com.br";
  const customSite = (layout: "nested" | "flat" = "nested") =>
    createProductionGateway({
      siteBaseDomain: SITE_BASE,
      layout,
      releases: { current: (id: string) => (id === PROJECT ? { projectId: id, digest: fx.digest.current, seq: 1, at: 1 } : undefined) },
      artifacts: { lookup: async () => undefined, open: async () => { throw new Error("static path must not be used"); } },
      dynamic: fx.dynamic,
      resolveProject: (authority) => (authority === CUSTOM ? PROJECT : undefined),
      trustedProxies: new Set(["10.0.0.1"]),
    });

  test("a resolved custom host serves the project's release; any other host is an empty 404 that never reaches the app", async () => {
    const gateway = customSite();
    fx.handler.fn = () => new Response("custom ok");
    const served = await gateway.fetch(new Request(`https://${CUSTOM}/page?x=1`));
    expect([served.status, await served.text()]).toEqual([200, "custom ok"]);
    expect(fx.seen[0]).toMatchObject({ url: "/page?x=1" });
    expect(fx.calls).toEqual([{ kind: "site", id: PROJECT }]);
    for (const host of ["other.cliente.com.br", `${CUSTOM}.evil.example`, "cliente.com.br"]) {
      const refused = await gateway.fetch(new Request(`https://${host}/`));
      expect(refused.status).toBe(404);
      expect(await refused.text()).toBe("");
    }
    expect(fx.seen).toHaveLength(1);
  });

  test("on a custom host a Set-Cookie with a Domain attribute is always dropped, even in the nested layout; host-only cookies pass", async () => {
    const gateway = customSite("nested");
    fx.handler.fn = () => {
      const headers = new Headers();
      headers.append("set-cookie", "a=1; Path=/; HttpOnly");
      headers.append("set-cookie", "b=2; Domain=cliente.com.br");
      headers.append("set-cookie", "c=3; path=/; DOMAIN=.cliente.com.br; Secure");
      headers.append("set-cookie", "d=4; domain =cliente.com.br");
      headers.append("set-cookie", "__Host-mf_auth.session=evil; Path=/; Secure");
      headers.append("set-cookie", "e=5; Max-Age=60");
      return new Response("c", { headers });
    };
    const custom = await gateway.fetch(new Request(`https://${CUSTOM}/`));
    expect(custom.headers.getSetCookie()).toEqual(["a=1; Path=/; HttpOnly", "e=5; Max-Age=60"]);
    // The project's own site host keeps the nested layout's behaviour (Domain passes), so only custom hosts are stricter.
    const site = await siteReq("/");
    expect(site.headers.getSetCookie()).toEqual(["a=1; Path=/; HttpOnly", "b=2; Domain=cliente.com.br", "c=3; path=/; DOMAIN=.cliente.com.br; Secure", "d=4; domain =cliente.com.br", "e=5; Max-Age=60"]);
  });

  test("the identity headers a client sends never reach the app, and the host it sees is the customer's", async () => {
    const gateway = customSite();
    await gateway.fetch(new Request(`https://${CUSTOM}/`, { headers: { "x-forwarded-host": "evil.example", "x-manyforge-project": "prj_x", forwarded: "host=evil" } }));
    expect(fx.seen[0]?.headers["x-forwarded-host"]).toBe(CUSTOM);
    expect(fx.seen[0]?.headers["x-manyforge-project"]).toBeUndefined();
    expect(fx.seen[0]?.headers.forwarded).toBeUndefined();
    expect(fx.seen[0]?.headers.host).toBe(CUSTOM);
  });

  test("dropSetCookie: the custom flag adds the Domain rule to any layout and changes nothing else", () => {
    for (const layout of ["nested", "flat"] as const) {
      expect(dropSetCookie("a=1; Domain=x.com", layout, true)).toBe(true);
      expect(dropSetCookie("a=1; Path=/", layout, true)).toBe(false);
      expect(dropSetCookie("__Host-mf_preview=x", layout, true)).toBe(true);
    }
    expect(dropSetCookie("a=1; Domain=x.com", "nested")).toBe(false);
  });
});
