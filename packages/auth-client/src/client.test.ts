import { describe, expect, jest, spyOn, test } from "bun:test";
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

/**
 * Better Auth keeps its own session atom next to this client. After every sign-in/up/out it toggles a signal from a
 * `setTimeout(…, 10)` and the atom then refetches `/get-session`; the refetch's first state change re-publishes the
 * atom's *previous* value (`isRefetching: true`) before the answer arrives. These tests run on a model server whose
 * `/get-session` answers are held and released by the test, and on fake timers, so every interleaving is chosen by the
 * test and none depends on elapsed time.
 */
describe("onSessionChange ordering against Better Auth's own refetches", () => {
  const USER = { id: "u1", email: "ada@example.com", name: "Ada", emailVerified: true, image: null, createdAt: "2026-01-01T00:00:00.000Z" };
  const SESSION = { user: USER, session: { id: "s1", expiresAt: "2999-01-01T00:00:00.000Z" } };
  const ADA = "ada@example.com";
  const emailOf = (s: { user: { email: string } } | null) => (s === null ? null : s.user.email);

  type HeldGet = { readonly answer: unknown; release(): void };

  /** A server with one session flag. While `hold` is set a `/get-session` answer is fixed when the request arrives and sent when released. */
  function sessionServer() {
    let signedIn = false;
    const queue: HeldGet[] = [];
    const waiting: ((get: HeldGet) => void)[] = [];
    const server = {
      hold: false,
      setSignedIn(value: boolean) {
        signedIn = value;
      },
      /** Resolves with the next held `/get-session` request (already queued or not yet made). */
      nextGet: () => new Promise<HeldGet>((resolve) => {
        const queued = queue.shift();
        if (queued !== undefined) resolve(queued);
        else waiting.push(resolve);
      }),
      fetch: (async (input: unknown, init?: RequestInit) => {
        const url = typeof input === "string" ? input : String((input as Request).url);
        if (url.endsWith("/sign-in/email")) {
          signedIn = true;
          return json({ user: USER, token: "t", redirect: false });
        }
        if (url.endsWith("/sign-out")) {
          signedIn = false;
          return json({ success: true });
        }
        if (url.endsWith("/get-session") && (init?.method ?? "GET") === "GET") {
          const answer = signedIn ? SESSION : null;
          if (!server.hold) return json(answer);
          return new Promise<Response>((resolve) => {
            const get: HeldGet = { answer, release: () => resolve(json(answer)) };
            const waiter = waiting.shift();
            if (waiter !== undefined) waiter(get);
            else queue.push(get);
          });
        }
        return json({}, 404);
      }) as unknown as typeof fetch,
    };
    return server;
  }

  /** Lets promise continuations that are already unblocked run (no timers; the model server never does I/O). */
  const drain = async () => {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  };

  function harness() {
    const server = sessionServer();
    const auth = createAuth({ fetch: server.fetch });
    const seen: (string | null)[] = [];
    const stop = auth.onSessionChange((session) => seen.push(emailOf(session)));
    return { server, auth, seen, stop };
  }

  /** Signs in and lets Better Auth's own post-sign-in refetch complete, so its atom holds the signed-in session. */
  async function signedInWithAtomCurrent(h: ReturnType<typeof harness>) {
    expect((await h.auth.signIn({ email: ADA, password: "password123" })).error).toBeNull();
    h.server.hold = true;
    jest.advanceTimersByTime(10); // Better Auth's signal for the sign-in
    const atomRead = await h.server.nextGet();
    atomRead.release();
    await drain();
    expect(h.seen).toEqual([ADA]);
  }

  async function withFakeTimers(body: () => Promise<void>) {
    jest.useFakeTimers();
    try {
      await body();
    } finally {
      jest.useRealTimers();
    }
  }

  test("signing out does not re-publish the signed-in session when Better Auth starts its refetch", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        expect((await h.auth.signOut()).error).toBeNull();
        expect(h.seen).toEqual([ADA, null]);

        jest.advanceTimersByTime(10); // Better Auth's signal for the sign-out: its atom refetch starts now
        const refetch = await h.server.nextGet();
        expect(refetch.answer).toBeNull();
        await drain();
        expect(h.seen).toEqual([ADA, null]); // the atom still holds the old session while it refetches

        refetch.release();
        await drain();
        expect(h.seen).toEqual([ADA, null]);
      } finally {
        h.stop();
      }
    }));

  test("a session read that was in flight when the user signed out cannot bring the session back", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        const read = h.auth.getSession(); // answered by the server before the sign-out
        const preLogout = await h.server.nextGet();
        expect(preLogout.answer).toEqual(SESSION);

        expect((await h.auth.signOut()).error).toBeNull();
        expect(h.seen).toEqual([ADA, null]);

        preLogout.release();
        expect((await read).error).toBeNull(); // the caller still gets its own answer
        await drain();
        expect(h.seen).toEqual([ADA, null]);
      } finally {
        h.stop();
      }
    }));

  test("of two concurrent reads the one that was sent last wins, whatever order they return in", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        h.server.hold = true;
        const first = h.auth.getSession(); // sent while signed out
        const firstGet = await h.server.nextGet();
        h.server.setSignedIn(true);
        const second = h.auth.getSession(); // sent after sign-in elsewhere
        const secondGet = await h.server.nextGet();
        secondGet.release();
        await second;
        firstGet.release();
        await first;
        await drain();
        expect(h.seen).toEqual([ADA]);
      } finally {
        h.stop();
      }
    }));

  test("a Better Auth refetch that was already running when the user signed out is not mistaken for the new state", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        // A refetch of Better Auth's atom (here started by a repeated sign-in's signal; focus or polling behave the same)
        // that the server answers before the sign-out.
        h.server.hold = false;
        expect((await h.auth.signIn({ email: ADA, password: "password123" })).error).toBeNull();
        h.server.hold = true;
        jest.advanceTimersByTime(10);
        const stale = await h.server.nextGet();
        expect(stale.answer).toEqual(SESSION);

        expect((await h.auth.signOut()).error).toBeNull();
        expect(h.seen).toEqual([ADA, null]);

        stale.release(); // arrives after the sign-out, before the sign-out's own signal fires
        await drain();
        expect(h.seen).toEqual([ADA, null]);

        jest.advanceTimersByTime(10);
        const fresh = await h.server.nextGet();
        expect(fresh.answer).toBeNull();
        fresh.release();
        await drain();
        expect(h.seen).toEqual([ADA, null]);
      } finally {
        h.stop();
      }
    }));

  test("resubscribing after a sign-out does not replay the atom's stale signed-in value", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        expect((await h.auth.signOut()).error).toBeNull();
        expect(h.seen).toEqual([ADA, null]);
        h.stop();

        const again: (string | null)[] = [];
        const stopAgain = h.auth.onSessionChange((session) => again.push(emailOf(session)));
        try {
          expect(again).toEqual([]); // nothing on subscription, and above all not the session that ended
          jest.advanceTimersByTime(10); // the sign-out's signal: the atom refetches
          const refetch = await h.server.nextGet();
          await drain();
          expect(again).toEqual([]);
          refetch.release();
          await drain();
          expect(again).toEqual([]); // the answer is "signed out", which this client already reported
          expect(h.seen).toEqual([ADA, null]);
        } finally {
          stopAgain();
        }
      } finally {
        h.stop();
      }
    }));

  test("resubscribing does not believe a Better Auth refetch that was already in flight", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        h.server.hold = false;
        expect((await h.auth.signIn({ email: ADA, password: "password123" })).error).toBeNull();
        h.server.hold = true;
        jest.advanceTimersByTime(10);
        const stale = await h.server.nextGet(); // answered "signed in" by the server before the sign-out
        expect(stale.answer).toEqual(SESSION);
        expect((await h.auth.signOut()).error).toBeNull();
        h.stop();

        const again: (string | null)[] = [];
        const stopAgain = h.auth.onSessionChange((session) => again.push(emailOf(session)));
        try {
          stale.release();
          await drain();
          expect(again).toEqual([]);
        } finally {
          stopAgain();
        }
      } finally {
        h.stop();
      }
    }));

  test("a Better Auth refetch that answers late does not overwrite a newer explicit read", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        h.server.hold = false;
        expect((await h.auth.signIn({ email: ADA, password: "password123" })).error).toBeNull();
        h.server.hold = true;
        jest.advanceTimersByTime(10);
        const stale = await h.server.nextGet(); // the atom's refetch, answered "signed in"
        expect(stale.answer).toEqual(SESSION);

        h.server.setSignedIn(false); // the session ended elsewhere
        const read = h.auth.getSession();
        (await h.server.nextGet()).release();
        expect((await read).data).toBeNull();
        expect(h.seen).toEqual([ADA, null]);

        stale.release();
        await drain();
        expect(h.seen).toEqual([ADA, null]);
      } finally {
        h.stop();
      }
    }));

  test("an explicit read that answers late does not overwrite a newer Better Auth refetch", () =>
    withFakeTimers(async () => {
      const h = harness();
      try {
        await signedInWithAtomCurrent(h);
        const older = h.auth.getSession(); // sent while signed in
        const olderGet = await h.server.nextGet();
        expect(olderGet.answer).toEqual(SESSION);

        h.server.setSignedIn(false); // the session ended elsewhere
        // Better Auth then refetches on its own (the sign-in signal below stands in for focus or another tab).
        h.server.hold = false;
        expect((await h.auth.signIn({ email: ADA, password: "password123" })).error).toBeNull();
        h.server.setSignedIn(false);
        h.server.hold = true;
        jest.advanceTimersByTime(10);
        const refetch = await h.server.nextGet();
        expect(refetch.answer).toBeNull();
        refetch.release();
        await drain();
        expect(h.seen).toEqual([ADA, null]);

        olderGet.release();
        await older;
        await drain();
        expect(h.seen).toEqual([ADA, null]);
      } finally {
        h.stop();
      }
    }));
});

/** The refetches Better Auth makes on its own (focus, another tab) must still reach listeners. */
describe("onSessionChange keeps following Better Auth's focus and cross-tab refetches", () => {
  const SESSION = {
    user: { id: "u1", email: "ada@example.com", name: "Ada", emailVerified: true, image: null, createdAt: "2026-01-01T00:00:00.000Z" },
    session: { id: "s1", expiresAt: "2999-01-01T00:00:00.000Z" },
  };
  const drain = async () => {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  };
  type Manager = { setFocused?(focused: boolean): void; listeners: Set<(message: unknown) => void> };
  const manager = (name: string) => (globalThis as unknown as Record<symbol, Manager | undefined>)[Symbol.for(name)];

  /** A page-like environment: Better Auth only wires focus and storage listeners when `window` exists. */
  async function inPage(body: () => Promise<void>) {
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = { window: g.window, document: g.document };
    const target = () => ({ addEventListener() {}, removeEventListener() {}, visibilityState: "visible" });
    g.window = target();
    g.document = target();
    jest.useFakeTimers();
    try {
      await body();
    } finally {
      jest.useRealTimers();
      if (saved.window === undefined) delete g.window;
      else g.window = saved.window;
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
    }
  }

  test("a focus refetch and a storage (other tab) refetch report a session that changed elsewhere", () =>
    inPage(async () => {
      let session: unknown = null;
      const { fetch } = stub(() => json(session));
      const auth = createAuth({ fetch });
      const seen: (string | null)[] = [];
      const stop = auth.onSessionChange((s) => seen.push(s === null ? null : s.user.email));
      try {
        jest.advanceTimersByTime(0); // Better Auth's initial read on mount
        await drain();
        expect(seen).toEqual([null]);

        session = SESSION; // another tab signed in
        manager("better-auth:focus-manager")?.setFocused?.(true);
        await drain();
        expect(seen).toEqual([null, "ada@example.com"]);

        session = null; // and out again
        for (const listener of [...(manager("better-auth:broadcast-channel")?.listeners ?? [])]) listener({ event: "session", data: { trigger: "signout" } });
        await drain();
        expect(seen).toEqual([null, "ada@example.com", null]);
      } finally {
        stop();
      }
    }));
});
