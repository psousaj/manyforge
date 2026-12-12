import { describe, expect, spyOn, test } from "bun:test";
import { createAuth } from "./client";
import { AUTH_ERROR_CODES, type AuthErrorCode } from "./types";

type Call = { url: string; method: string; credentials: string | undefined; body: unknown };

function stub(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchStub = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: typeof input === "string" ? input : String((input as Request).url),
      method: init?.method ?? "GET",
      credentials: init?.credentials,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, fetch: fetchStub };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createAuth", () => {
  test("exposes exactly the documented methods", () => {
    expect(Object.keys(createAuth()).sort()).toEqual(
      ["getConfig", "getSession", "onSessionChange", "signIn", "signInWith", "signOut", "signUp"],
    );
  });

  test("requests are same-origin /api/auth with credentials same-origin by default", async () => {
    const { calls, fetch } = stub(() => json({ enabled: true, emailPassword: true, providers: ["github"] }));
    const auth = createAuth({ fetch });
    expect(await auth.getConfig()).toEqual({ data: { enabled: true, emailPassword: true, providers: ["github"] }, error: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/auth/mf/config");
    expect(calls[0]?.credentials).toBe("same-origin");

    const { calls: include, fetch: includeFetch } = stub(() => json({ enabled: true, emailPassword: true, providers: [] }));
    await createAuth({ fetch: includeFetch, credentials: "include" }).getConfig();
    expect(include[0]?.credentials).toBe("include");
  });

  test("a failed fetch is a `network` result, never a throw, for every method", async () => {
    const { fetch } = stub(() => {
      throw new TypeError("Failed to fetch");
    });
    const auth = createAuth({ fetch });
    const results = await Promise.all([
      auth.signUp({ email: "a@example.com", password: "password123", name: "A" }),
      auth.signIn({ email: "a@example.com", password: "password123" }),
      auth.signInWith("github", { callbackURL: "/" }),
      auth.signOut(),
      auth.getSession(),
      auth.getConfig(),
    ]);
    for (const result of results) expect(result).toEqual({ data: null, error: { code: "network", status: 0 } });
  });

  test("HTTP errors are typed results", async () => {
    const replies: [() => Response, AuthErrorCode, number][] = [
      [() => json({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }, 401), "invalid_credentials", 401],
      [() => json({ message: "Too many requests. Please try again later." }, 429), "rate_limited", 429],
      [() => new Response(null, { status: 404 }), "unavailable", 404],
      [() => new Response(null, { status: 500 }), "server_error", 500],
      [() => json({ code: "NEW_CODE_FROM_THE_FUTURE" }, 400), "unknown", 400],
    ];
    for (const [response, code, status] of replies) {
      const { fetch } = stub(response);
      const result = await createAuth({ fetch }).signIn({ email: "a@example.com", password: "password123" });
      expect(result).toEqual({ data: null, error: { code, status } });
    }
  });

  test("an unreadable success body is an error result, not garbage data", async () => {
    const { fetch } = stub(() => json({ unexpected: true }));
    const auth = createAuth({ fetch });
    expect((await auth.getConfig()).error?.code).toBe("network");
    expect((await auth.signIn({ email: "a@example.com", password: "password123" })).error?.code).toBe("network");
    expect((await auth.getSession()).error?.code).toBe("network");
  });

  test("signInWith refuses an unknown provider or empty callback without sending a request", async () => {
    const { calls, fetch } = stub(() => json({}));
    const auth = createAuth({ fetch });
    expect(await auth.signInWith("facebook" as never, { callbackURL: "/" })).toEqual({
      data: null,
      error: { code: "invalid_request", status: 0 },
    });
    expect((await auth.signInWith("github", { callbackURL: "" })).error?.code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });

  test("every error code a call can return is in the stable set", async () => {
    const { fetch } = stub(() => json({ code: "WHATEVER" }, 418));
    const result = await createAuth({ fetch }).getConfig();
    expect(AUTH_ERROR_CODES).toContain(result.error?.code as never);
  });

  test("onSessionChange: the unsubscribe function stops delivery and is idempotent", async () => {
    let session: unknown = null;
    const { fetch } = stub(() => json(session));
    const auth = createAuth({ fetch });
    const seen: unknown[] = [];
    const stop = auth.onSessionChange((s) => seen.push(s));
    await auth.getSession();
    expect(seen).toEqual([null]);
    await auth.getSession(); // unchanged: no repeat
    expect(seen).toEqual([null]);
    stop();
    stop();
    session = {
      user: { id: "u1", email: "a@example.com", name: "A", emailVerified: false, image: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      session: { id: "s1", token: "secret-token", userId: "u1", expiresAt: "2026-02-01T00:00:00.000Z" },
    };
    const result = await auth.getSession();
    expect(seen).toEqual([null]);
    // The token is never exposed.
    expect(result.data).toEqual({
      user: { id: "u1", email: "a@example.com", name: "A", emailVerified: false, image: null, createdAt: "2026-01-01T00:00:00.000Z" },
      session: { id: "s1", expiresAt: "2026-02-01T00:00:00.000Z" },
    });
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });

  test("a throwing listener does not break other listeners or the call", async () => {
    const { fetch } = stub(() => json(null));
    const auth = createAuth({ fetch });
    const seen: unknown[] = [];
    const logged: unknown[][] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args));
    try {
      auth.onSessionChange(() => {
        throw new Error("listener bug");
      });
      auth.onSessionChange((s) => seen.push(s));
      expect((await auth.getSession()).error).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([null]);
    expect(logged).toHaveLength(1);
  });
});
