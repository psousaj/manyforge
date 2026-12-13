import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CloudflareSaasProvider, DEFAULT_PAUSE_MS, MAX_PAUSE_MS } from "./cloudflare";
import { ProviderError, isProviderActive } from "./provider";

const ZONE = "0123456789abcdef0123456789abcdef";
const TOKEN = "cf-secret-token-0123456789abcdefABCDEF";

type Recorded = { method: string; path: string; search: string; headers: Headers; body: unknown };
type Behavior = (request: Request, url: URL) => Response | Promise<Response> | undefined;

const cf = (result: unknown, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...extra }), { status: 200, headers: { "Content-Type": "application/json" } });
const cfError = (status: number, codes: number[], headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ success: false, errors: codes.map((code) => ({ code, message: `SECRET-BODY-${code}` })), result: null }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const entry = (id: string, hostname: string, status = "pending", ssl = "initializing") => ({ id, hostname, status, ssl: { status: ssl } });

let server: ReturnType<typeof Bun.serve>;
let requests: Recorded[];
let behavior: Behavior;
let hostnames: Map<string, ReturnType<typeof entry>>;
let now: number;

function defaultApi(request: Request, url: URL): Response | undefined {
  const prefix = `/client/v4/zones/${ZONE}/custom_hostnames`;
  if (!url.pathname.startsWith(prefix)) return new Response("not found", { status: 404 });
  const id = url.pathname.slice(prefix.length + 1);
  const last = requests.at(-1) as Recorded;
  if (request.method === "GET" && id === "") {
    const wanted = url.searchParams.get("hostname");
    const all = [...hostnames.values()].filter((h) => wanted === null || h.hostname === wanted);
    const perPage = Number(url.searchParams.get("per_page") ?? "20");
    const page = Number(url.searchParams.get("page") ?? "1");
    return cf(all.slice((page - 1) * perPage, page * perPage), { result_info: { page, per_page: perPage, total_pages: Math.max(1, Math.ceil(all.length / perPage)) } });
  }
  if (request.method === "POST" && id === "") {
    const body = last.body as { hostname: string };
    if ([...hostnames.values()].some((h) => h.hostname === body.hostname)) return cfError(409, [1406]);
    const created = entry(`id${hostnames.size + 1}`, body.hostname);
    hostnames.set(created.id, created);
    return cf(created);
  }
  const found = hostnames.get(id);
  if (found === undefined) return cfError(404, [1551]);
  if (request.method === "GET") return cf(found);
  if (request.method === "PATCH") return cf(found);
  if (request.method === "DELETE") {
    hostnames.delete(id);
    return cf({ id });
  }
  return undefined;
}

beforeEach(() => {
  requests = [];
  hostnames = new Map();
  behavior = () => undefined;
  now = 1_800_000_000_000;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      requests.push({ method: request.method, path: url.pathname, search: url.search, headers: request.headers, body: text === "" ? undefined : JSON.parse(text) });
      return (await behavior(request, url)) ?? defaultApi(request, url) ?? new Response("no", { status: 500 });
    },
  });
});
afterEach(async () => {
  await server.stop(true);
});

const provider = (options: Partial<ConstructorParameters<typeof CloudflareSaasProvider>[0]> = {}) =>
  new CloudflareSaasProvider({ zoneId: ZONE, apiToken: TOKEN, baseUrl: `http://127.0.0.1:${server.port}/client/v4`, clock: () => now, ...options });

async function failure(work: Promise<unknown>): Promise<ProviderError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error("expected a ProviderError");
}

describe("create", () => {
  test("posts an HTTP-validated DV custom hostname with the bearer token and returns the statuses", async () => {
    const created = await provider().create("www.cliente.com.br");
    expect(created).toEqual({ id: "id1", status: "pending", sslStatus: "initializing" });
    expect(isProviderActive(created)).toBe(false);
    const post = requests.find((r) => r.method === "POST") as Recorded;
    expect(post.body).toEqual({ hostname: "www.cliente.com.br", ssl: { method: "http", type: "dv", bundle_method: "ubiquitous", wildcard: false } });
    expect(post.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(post.path).toBe(`/client/v4/zones/${ZONE}/custom_hostnames`);
  });

  test("looks the hostname up first and adopts an existing one without posting", async () => {
    hostnames.set("existing", entry("existing", "www.cliente.com.br", "active", "active"));
    const adopted = await provider().create("www.cliente.com.br");
    expect(adopted).toEqual({ id: "existing", status: "active", sslStatus: "active" });
    expect(isProviderActive(adopted)).toBe(true);
    expect(requests.map((r) => r.method)).toEqual(["GET"]);
    expect(requests[0]?.search).toContain("hostname=www.cliente.com.br");
  });

  test("a second create of the same name is a no-op adoption (retry after a crash)", async () => {
    const p = provider();
    const first = await p.create("www.cliente.com.br");
    const second = await p.create("www.cliente.com.br");
    expect(second).toEqual(first);
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  test("losing a race (lookup misses, POST answers 409 / code 1406) adopts the winner", async () => {
    let lookups = 0;
    behavior = (request, url) => {
      if (request.method === "GET" && url.searchParams.has("hostname")) {
        lookups += 1;
        return cf(lookups === 1 ? [] : [entry("raced", "www.cliente.com.br", "pending", "pending_validation")]);
      }
      if (request.method === "POST") return cfError(400, [1406]);
      return undefined;
    };
    expect(await provider().create("www.cliente.com.br")).toEqual({ id: "raced", status: "pending", sslStatus: "pending_validation" });
  });

  test("ignores look-alike hostnames returned by the lookup", async () => {
    behavior = (request, url) => (request.method === "GET" && url.searchParams.has("hostname") ? cf([entry("other", "www.cliente.com.br.evil.example")]) : undefined);
    expect((await provider().create("www.cliente.com.br")).id).toBe("id1");
  });

  test("statuses outside the fixed alphabet become 'unknown'", async () => {
    hostnames.set("x", { id: "x", hostname: "www.cliente.com.br", status: "<b>Active</b>", ssl: { status: "A".repeat(100) } });
    expect(await provider().create("www.cliente.com.br")).toEqual({ id: "x", status: "unknown", sslStatus: "unknown" });
  });
});

describe("get, refresh, delete", () => {
  test("get returns the current statuses; 404 is undefined", async () => {
    hostnames.set("h1", entry("h1", "www.cliente.com.br", "active", "active"));
    const p = provider();
    expect(await p.get("h1")).toEqual({ id: "h1", status: "active", sslStatus: "active" });
    expect(await p.get("gone")).toBeUndefined();
  });

  test("refresh is a no-change PATCH of the same validation settings", async () => {
    hostnames.set("h1", entry("h1", "www.cliente.com.br", "pending", "pending_validation"));
    expect(await provider().refresh("h1")).toEqual({ id: "h1", status: "pending", sslStatus: "pending_validation" });
    const patch = requests.find((r) => r.method === "PATCH") as Recorded;
    expect(patch.path).toEndWith("/custom_hostnames/h1");
    expect(patch.body).toEqual({ ssl: { method: "http", type: "dv" } });
    expect(await provider().refresh("gone")).toBeUndefined();
  });

  test("delete removes it; deleting what is already gone (404) succeeds", async () => {
    hostnames.set("h1", entry("h1", "www.cliente.com.br"));
    const p = provider();
    await p.delete("h1");
    expect(hostnames.size).toBe(0);
    await p.delete("h1");
    expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(2);
  });

  test("an identifier that is not a plain id is refused before any request is made", async () => {
    const p = provider();
    for (const bad of ["../zones", "a/b", "a?b=c", "", "a b", "h1#x"]) {
      await expect(p.get(bad)).rejects.toBeInstanceOf(TypeError);
      await expect(p.delete(bad)).rejects.toBeInstanceOf(TypeError);
    }
    expect(requests).toEqual([]);
  });
});

describe("list", () => {
  test("pages through every hostname", async () => {
    for (let i = 1; i <= 120; i++) hostnames.set(`h${i}`, entry(`h${i}`, `s${i}.cliente.com.br`));
    const all = await provider().list();
    expect(all).toHaveLength(120);
    expect(all[0]).toEqual({ id: "h1", hostname: "s1.cliente.com.br" });
    expect(requests.filter((r) => r.method === "GET")).toHaveLength(3);
  });
});

describe("failures", () => {
  test("a 5xx carries the status and Cloudflare's error codes, never the body", async () => {
    behavior = () => cfError(500, [1000, 1001]);
    const error = await failure(provider().get("h1"));
    expect(error).toMatchObject({ kind: "http", status: 500, codes: [1000, 1001] });
    expect(error.message).toBe("domain provider answered HTTP 500 (error codes 1000, 1001)");
    expect(error.message).not.toContain("SECRET-BODY");
    expect(JSON.stringify(error)).not.toContain("SECRET-BODY");
  });

  test("a 4xx other than 404 is an error too", async () => {
    behavior = () => cfError(403, [10000]);
    expect(await failure(provider().delete("h1"))).toMatchObject({ kind: "http", status: 403, codes: [10000] });
  });

  test("a 200 with success:false or a malformed body is invalid_response", async () => {
    behavior = () => new Response(JSON.stringify({ success: false, errors: [], result: null }), { status: 200 });
    expect(await failure(provider().get("h1"))).toMatchObject({ kind: "invalid_response" });
    behavior = () => new Response("<html>oops</html>", { status: 200 });
    expect(await failure(provider().get("h1"))).toMatchObject({ kind: "invalid_response" });
    behavior = () => cf({ id: "../x", hostname: "a.b.c", status: "active", ssl: { status: "active" } });
    expect(await failure(provider().get("h1"))).toMatchObject({ kind: "invalid_response" });
    behavior = () => cf("not an object");
    expect(await failure(provider().get("h1"))).toMatchObject({ kind: "invalid_response" });
  });

  test("an oversized response is refused", async () => {
    behavior = () => new Response("x".repeat(2 * 1024 * 1024), { status: 200 });
    expect(await failure(provider().get("h1"))).toMatchObject({ kind: "invalid_response" });
  });

  test("the deadline aborts a call that never answers", async () => {
    behavior = () => new Promise<Response>(() => {});
    const started = Date.now();
    const error = await failure(provider({ timeoutMs: 150 }).get("h1"));
    expect(error.kind).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a body that stalls after the headers is also cut off by the deadline", async () => {
    behavior = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"success":'));
          },
        }),
        { status: 200 },
      );
    expect((await failure(provider({ timeoutMs: 150 }).get("h1"))).kind).toBe("timeout");
  });

  test("redirects are never followed, so the token cannot be bounced to another host", async () => {
    let hit = false;
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        hit = true;
        return cf({});
      },
    });
    try {
      behavior = () => new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${other.port}/steal` } });
      const error = await failure(provider().get("h1"));
      expect(error.kind).toBe("network");
      expect(hit).toBe(false);
      expect(error.message).not.toContain("127.0.0.1");
    } finally {
      await other.stop(true);
    }
  });

  test("an unreachable endpoint is a network error with a fixed message", async () => {
    const dead = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = dead.port;
    await dead.stop(true);
    const error = await failure(provider({ baseUrl: `http://127.0.0.1:${port}/client/v4` }).get("h1"));
    expect(error).toMatchObject({ kind: "network" });
    expect(error.message).toBe("domain provider could not be reached");
  });
});

describe("rate limiting", () => {
  test("a 429 pauses the provider for Retry-After seconds; calls inside the pause are refused locally", async () => {
    behavior = () => cfError(429, [971], { "Retry-After": "30" });
    const p = provider();
    const first = await failure(p.get("h1"));
    expect(first).toMatchObject({ kind: "http", status: 429, retryAfterMs: 30_000 });
    expect(p.pausedUntil).toBe(now + 30_000);
    const count = requests.length;
    now += 10_000;
    const second = await failure(p.get("h1"));
    expect(second).toMatchObject({ kind: "paused", retryAfterMs: 20_000 });
    expect(requests).toHaveLength(count); // nothing reached the network
    now += 20_000;
    expect(p.pausedUntil).toBe(0);
    behavior = () => undefined;
    hostnames.set("h1", entry("h1", "www.cliente.com.br"));
    expect((await p.get("h1"))?.id).toBe("h1");
  });

  test("Retry-After as an HTTP date, missing, absurd or negative", async () => {
    const p = provider();
    behavior = () => cfError(429, [], { "Retry-After": new Date(now + 90_000).toUTCString() });
    expect(await failure(p.get("h1"))).toMatchObject({ retryAfterMs: 90_000 });
    now += 100_000;
    behavior = () => cfError(429, []);
    expect(await failure(p.get("h1"))).toMatchObject({ retryAfterMs: DEFAULT_PAUSE_MS });
    now += DEFAULT_PAUSE_MS + 1;
    behavior = () => cfError(429, [], { "Retry-After": "999999999" });
    expect(await failure(p.get("h1"))).toMatchObject({ retryAfterMs: MAX_PAUSE_MS });
    now += MAX_PAUSE_MS + 1;
    behavior = () => cfError(429, [], { "Retry-After": "-5" });
    expect(await failure(p.get("h1"))).toMatchObject({ retryAfterMs: DEFAULT_PAUSE_MS });
  });
});

describe("the credential never leaks", () => {
  test("not through JSON, Object.keys, spreading, inspect or String()", () => {
    const p = provider();
    for (const text of [JSON.stringify(p), Object.keys(p).join(","), JSON.stringify({ ...p }), Bun.inspect(p), String(p), Bun.inspect({ p })]) {
      expect(text).not.toContain(TOKEN);
    }
  });

  test("not through any error", async () => {
    const cases: Behavior[] = [() => cfError(500, [1]), () => new Response("boom", { status: 502 }), () => cfError(429, [], { "Retry-After": "5" }), () => new Response("not json", { status: 200 })];
    for (const make of cases) {
      behavior = make;
      const p = provider();
      const error = await failure(p.create("www.cliente.com.br"));
      for (const text of [error.message, JSON.stringify(error), String(error.stack ?? ""), Bun.inspect(error)]) expect(text).not.toContain(TOKEN);
    }
  });

  test("a malformed zone or token is refused at construction, without echoing it", () => {
    expect(() => provider({ zoneId: "nope" })).toThrow("zoneId must be 32 hexadecimal characters");
    try {
      provider({ apiToken: "short" });
    } catch (error) {
      expect((error as Error).message).not.toContain("short");
    }
    expect(() => provider({ apiToken: "has space in it 12345" })).toThrow(TypeError);
  });
});
