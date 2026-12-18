import { describe, expect, it, vi } from "vitest";
import { createApi } from "./client";
import { ApiError, buildUrl, createHttp, type FetchLike } from "./http";

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  };
  return { fetch, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const headerOf = (init: RequestInit, name: string) => new Headers(init.headers).get(name);

function setup(respond: (call: Call) => Response) {
  const { fetch, calls } = fakeFetch(respond);
  const onUnauthorized = vi.fn();
  const http = createHttp({ fetch, onUnauthorized });
  return { http, api: createApi(http), calls, onUnauthorized };
}

describe("request headers and credentials", () => {
  it("sends the dashboard header and same-origin credentials on GET", async () => {
    const { api, calls } = setup(() => json(200, { projects: [], nextCursor: null }));
    await api.listProjects();
    const call = calls[0]!;
    expect(call.url).toBe("/v1/projects?limit=200");
    expect(call.init.method).toBe("GET");
    expect(call.init.credentials).toBe("same-origin");
    expect(headerOf(call.init, "X-ManyForge-Dashboard")).toBe("1");
    expect(headerOf(call.init, "Authorization")).toBeNull();
    expect(call.init.body).toBeUndefined();
  });

  it("sends the same on dashboard session routes, with a JSON body", async () => {
    const { api, calls } = setup(() => new Response(null, { status: 204 }));
    await api.login("correct horse battery staple");
    const call = calls[0]!;
    expect(call.url).toBe("/dashboard/api/session");
    expect(call.init.method).toBe("POST");
    expect(call.init.credentials).toBe("same-origin");
    expect(headerOf(call.init, "X-ManyForge-Dashboard")).toBe("1");
    expect(headerOf(call.init, "Content-Type")).toBe("application/json");
    expect(JSON.parse(call.init.body as string)).toEqual({ password: "correct horse battery staple" });
  });

  it("percent-encodes path segments and builds the query", async () => {
    const { api, calls } = setup(() => json(200, { target: "production", source: "none", instanceId: null, truncated: false, untrusted: true, lines: [] }));
    await api.getLogs("prj_a/b", { target: "preview:loja", tail: 50, since: undefined });
    expect(calls[0]!.url).toBe("/v1/projects/prj_a%2Fb/logs?target=preview%3Aloja&tail=50");
  });

  it("refuses paths outside the API", () => {
    expect(() => buildUrl("/oauth/token")).toThrow(ApiError);
    expect(() => buildUrl("/v1/../dashboard")).toThrow(ApiError);
    expect(() => buildUrl("//evil.example/v1/")).toThrow(ApiError);
  });
});

describe("401 handling", () => {
  it("a 401 from /v1 clears the session through the handler and throws the API error", async () => {
    const { api, onUnauthorized } = setup(() => json(401, { error: { code: "unauthorized", message: "authentication required" } }));
    const error = await api.listProjects().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).code).toBe("unauthorized");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("a 401 from the session route (wrong password, no session) does not trigger the handler", async () => {
    const { api, onUnauthorized } = setup(() => json(401, { error: { code: "unauthorized", message: "x" } }));
    await expect(api.getSession()).rejects.toMatchObject({ status: 401 });
    await expect(api.login("wrong")).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("other statuses do not trigger it", async () => {
    const { api, onUnauthorized } = setup(() => json(403, { error: { code: "forbidden", message: "forbidden" } }));
    await expect(api.getServerRuntime()).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe("errors", () => {
  it("keeps the fixed code, message, details and Retry-After", async () => {
    const { api } = setup(() =>
      json(409, { error: { code: "stale_current", message: "current digest changed", details: { current: "a".repeat(64) } } }, { "Retry-After": "5" }),
    );
    const error = (await api.publish("prj_1", { digest: "b".repeat(64), expectedCurrentDigest: null }).catch((e: unknown) => e)) as ApiError;
    expect(error.code).toBe("stale_current");
    expect(error.message).toBe("current digest changed");
    expect(error.details).toEqual({ current: "a".repeat(64) });
    expect(error.retryAfterSeconds).toBe(5);
  });

  it("an error body that is not the documented shape is unexpected_response", async () => {
    const { api } = setup(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(api.listProjects()).rejects.toMatchObject({ status: 502, code: "unexpected_response" });
  });

  it("a network failure is network_error", async () => {
    const onUnauthorized = vi.fn();
    const http = createHttp({ fetch: () => Promise.reject(new TypeError("Failed to fetch")), onUnauthorized });
    await expect(createApi(http).listProjects()).rejects.toMatchObject({ status: 0, code: "network_error" });
  });

  it("a lockout is reported with its status (429 or 423)", async () => {
    for (const status of [429, 423]) {
      const { api } = setup(() => json(status, { error: { code: "too_many_attempts", message: "locked" } }, { "Retry-After": "900" }));
      await expect(api.login("x")).rejects.toMatchObject({ status, retryAfterSeconds: 900 });
    }
  });
});

describe("Zod parsing", () => {
  it("strips fields the dashboard does not know and keeps the ones it reads", async () => {
    const { api } = setup(() =>
      json(200, { projects: [{ id: "prj_1", name: "Loja", group: null, createdAt: "2026-12-18T10:00:00Z", futureField: { x: 1 } }], nextCursor: null }),
    );
    const list = await api.listProjects();
    expect(list).toEqual([{ id: "prj_1", name: "Loja", group: null, createdAt: "2026-12-18T10:00:00Z", siteUrl: null, siteSlug: null, siteShortId: null, siteUrls: [], live: null }]);
  });

  it("follows nextCursor until the last page", async () => {
    const d = "e".repeat(64);
    const { api, calls } = setup(({ url }) =>
      url.includes("cursor=c1")
        ? json(200, { projects: [{ id: "prj_2" }], nextCursor: null })
        : json(200, { projects: [{ id: "prj_1", live: { digest: d, seq: 2, at: "2026-12-18T10:00:00Z" } }], nextCursor: "c1" }),
    );
    const list = await api.listProjects();
    expect(list.map((p) => p.id)).toEqual(["prj_1", "prj_2"]);
    expect(list[0]!.live).toEqual({ digest: d, seq: 2, at: "2026-12-18T10:00:00Z" });
    expect(calls.map((c) => c.url)).toEqual(["/v1/projects?limit=200", "/v1/projects?limit=200&cursor=c1"]);
  });

  it("a preview row without a stored id is kept, unaddressable", async () => {
    const d = "f".repeat(64);
    const { api } = setup(() =>
      json(200, { previews: [{ previewId: null, digest: d, url: null, instance: null, createdAt: "2026-12-18T10:00:00Z", expiresAt: "2026-12-19T10:00:00Z" }] }),
    );
    expect(await api.listPreviews("prj_1")).toEqual([
      { previewId: null, digest: d, url: null, instance: null, createdAt: "2026-12-18T10:00:00Z", expiresAt: "2026-12-19T10:00:00Z" },
    ]);
  });

  it("a response of the wrong shape is invalid_response", async () => {
    const { api } = setup(() => json(200, { projects: [{ name: "no id" }] }));
    await expect(api.listProjects()).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("a non-JSON success body is invalid_response", async () => {
    const { api } = setup(() => new Response("ok", { status: 200 }));
    await expect(api.getServerRuntime()).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("204 resolves with nothing", async () => {
    const { api, calls } = setup(() => new Response(null, { status: 204 }));
    await expect(api.deleteProject("prj_1", "prj_1")).resolves.toBeUndefined();
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ confirm: "prj_1" });
  });

  it("publish distinguishes a finished 200 from a running 202", async () => {
    const d = "c".repeat(64);
    const done = setup(() => json(200, { digest: d, seq: 3, changed: true, at: "2026-12-18T10:00:00Z", siteUrl: "https://prj-x.example/", rolloutId: "ro_1", cleanupPending: true }));
    expect(await done.api.publish("prj_1", { digest: d, expectedCurrentDigest: null })).toMatchObject({
      pending: false,
      digest: d,
      seq: 3,
      rolloutId: "ro_1",
      cleanupPending: true,
    });
    const running = setup(() => json(202, { rolloutId: "ro_2", state: "starting" }));
    expect(await running.api.publish("prj_1", { digest: d, expectedCurrentDigest: null })).toEqual({ pending: true, rolloutId: "ro_2", state: "starting" });
  });

  it("server runtime tolerates a server that predates groups", async () => {
    const { api } = setup(() =>
      json(200, {
        reconciled: true,
        capacity: { instances: { used: 0, max: null }, memoryMiB: { used: 0, max: 2048 } },
        host: { memAvailableMiB: 4000, cgroupHeadroomMiB: null, freeDiskBytes: 10 },
        instances: [],
        unfinishedRollouts: [],
      }),
    );
    expect((await api.getServerRuntime()).groups).toEqual([]);
  });
});

describe("app wiring", () => {
  it("the shared client uses window.fetch and the registered session handler", async () => {
    const { api, setUnauthorizedHandler } = await import("./index");
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(401, { error: { code: "unauthorized", message: "x" } }));
    try {
      await expect(api.listReleases("prj_1")).rejects.toMatchObject({ status: 401 });
      expect(handler).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(url).toBe("/v1/projects/prj_1/releases");
      expect((init as RequestInit).credentials).toBe("same-origin");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("batch routes and the env secret flag", () => {
  const ok = (ids: string[]) => json(200, { results: ids.map((id) => ({ id, ok: true })) });

  it("each list posts its batch body to its own route and parses per-item results", async () => {
    const { api, calls } = setup((call) => ok(Object.values(JSON.parse(call.init.body as string)).find(Array.isArray) as string[]));
    await api.batchPreviews("prj_1", "revoke_access", ["a", "b"]);
    await api.batchDomains("prj_1", "remove", ["www.x.com.br"]);
    await api.batchAuthProviders("prj_1", "remove", ["github"]);
    const result = await api.batchSetGroup(["prj_1", "prj_2"], null);
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "POST /v1/projects/prj_1/previews/batch",
      "POST /v1/projects/prj_1/domains/batch",
      "POST /v1/projects/prj_1/auth/providers/batch",
      "POST /v1/projects/batch",
    ]);
    expect(calls.map((c) => JSON.parse(c.init.body as string))).toEqual([
      { action: "revoke_access", previewIds: ["a", "b"] },
      { action: "remove", hostnames: ["www.x.com.br"] },
      { action: "remove", providers: ["github"] },
      { action: "set_group", projectIds: ["prj_1", "prj_2"], group: null },
    ]);
    expect(result.results).toEqual([{ id: "prj_1", ok: true }, { id: "prj_2", ok: true }]);
  });

  it("a per-item failure keeps its code", async () => {
    const { api } = setup(() => json(200, { results: [{ id: "a", ok: false, error: { code: "preview_not_found", message: "gone" } }] }));
    expect((await api.batchPreviews("prj_1", "delete", ["a"])).results[0]?.error?.code).toBe("preview_not_found");
  });

  it("env PATCH carries the object form, unset and the secret map as given", async () => {
    const scopes = { scopes: [], updated: ["production"], rollout: null };
    const { api, calls } = setup(() => json(200, scopes));
    await api.updateEnv("prj_1", { scope: "production", set: { A: { value: "1", secret: false }, B: "2" }, unset: ["C"], secret: { D: true }, expectedRevision: 4 });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      scope: "production",
      set: { A: { value: "1", secret: false }, B: "2" },
      unset: ["C"],
      secret: { D: true },
      expectedRevision: 4,
    });
  });
});
