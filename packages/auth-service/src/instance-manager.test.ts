import { describe, expect, test } from "bun:test";
import type { ProjectAuthRow, ProjectAuthStore } from "@manyforge/storage";
import { createAuthCrypto } from "./crypto";
import {
  APP_DATABASE_ADDITIONAL_CONNECTIONS,
  APP_DATABASE_ADMIN_CONNECTIONS,
  APP_DATABASE_GATE_CONNECTIONS,
  AuthInstanceManager,
  MIN_AVAILABLE_CONNECTIONS,
  MIN_AVAILABLE_CONNECTIONS_WITH_APP_DATABASES,
  MAX_INSTANCES,
  POOL_MAX,
  requiredMaxConnections,
  SESSION_CACHE_MAX,
  SESSION_CACHE_TTL_MS,
} from "./instance-manager";

/** The Better Auth `getSession` result the seam returns, reduced to what the test needs. */
type Lookup = { session: { id: string; expiresAt: Date }; user: { id: string; email: string; name: string; emailVerified: boolean } };

function make(env: Record<string, string | undefined>): AuthInstanceManager {
  return new AuthInstanceManager({
    store: { get: () => undefined, listProviders: () => [] } as unknown as Pick<ProjectAuthStore, "get" | "listProviders">,
    provisioner: { getProjectSecret: () => undefined, getRuntimeConnectionString: () => undefined },
    crypto: createAuthCrypto({ masterKey: new Uint8Array(32).fill(1) }),
    siteOrigin: () => undefined,
    env,
  });
}

const PROJECT = "prj_00000000-0000-4000-8000-000000000000";
const READY_ROW = { enabled: true, state: "ready" } as ProjectAuthRow;

/** A manager whose `resolveSession` path is real except the Better Auth lookup, which the test supplies. */
function resolveManager(
  lookup: (projectId: string, headers: Headers) => Promise<Lookup | null>,
  get: () => ProjectAuthRow | undefined = () => READY_ROW,
  clock: () => number = Date.now,
  options: { maxEntries?: number } = {},
): AuthInstanceManager {
  return new AuthInstanceManager({
    store: { get, listProviders: () => [] } as unknown as Pick<ProjectAuthStore, "get" | "listProviders">,
    provisioner: { getProjectSecret: () => "secret", getRuntimeConnectionString: () => "postgres://x" },
    crypto: createAuthCrypto({ masterKey: new Uint8Array(32).fill(1) }),
    siteOrigin: () => `https://prj-00000000-0000-4000-8000-000000000000.example`,
    env: {},
    sessionLookup: lookup,
    clock,
    ...(options.maxEntries !== undefined ? { sessionCacheMaxEntries: options.maxEntries } : {}),
  });
}

const cookieWith = (token: string) => `__Host-mf_auth.session_token=${token}`;

describe("AuthInstanceManager startup guard", () => {
  test("refuses to be built while a Better Auth override is set in the environment", () => {
    for (const name of [
      "BETTER_AUTH_TELEMETRY",
      "BETTER_AUTH_TRUSTED_ORIGINS",
      "BETTER_AUTH_SECRET",
      "AUTH_SECRET",
      "BETTER_AUTH_SECRETS",
    ]) {
      expect(() => make({ [name]: "x" })).toThrow(name);
    }
  });

  test("builds with a clean environment; a project that is unknown is an empty 404", async () => {
    const manager = make({});
    const res = await manager.handle("prj_00000000-0000-4000-8000-000000000000", new Request("https://x.example/api/auth/get-session"));
    expect(res.status).toBe(404);
    await manager.close();
  });
});

describe("connection requirement", () => {
  test("is derived from its parts and the server's reservations", () => {
    expect(MIN_AVAILABLE_CONNECTIONS).toBe(MAX_INSTANCES * POOL_MAX + 4 + 4 + 5);
    expect(MIN_AVAILABLE_CONNECTIONS).toBe(85);
    expect(requiredMaxConnections({ superuserReserved: 3, reserved: 0 })).toBe(88); // PostgreSQL defaults
    expect(requiredMaxConnections({ superuserReserved: 10, reserved: 5 })).toBe(100);
  });

  test("app databases add the gate's ceiling and two admin connections; the shipped max_connections covers it", () => {
    expect(APP_DATABASE_GATE_CONNECTIONS).toBe(16);
    expect(APP_DATABASE_ADMIN_CONNECTIONS).toBe(2);
    expect(APP_DATABASE_ADDITIONAL_CONNECTIONS).toBe(18);
    expect(MIN_AVAILABLE_CONNECTIONS_WITH_APP_DATABASES).toBe(103);
    // deploy/postgres/postgresql.conf: max_connections = 110 with superuser_reserved_connections = 3.
    expect(requiredMaxConnections({ superuserReserved: 3, reserved: 0 }) + APP_DATABASE_ADDITIONAL_CONNECTIONS).toBeLessThanOrEqual(110);
  });
});

describe("resolveSession (ADR 0014 B6)", () => {
  const USER = { id: "u1", email: "a@example.com", name: "Ada", emailVerified: true };
  const resolved = (manager: AuthInstanceManager, token: string, clientIp?: string) => manager.resolveSession(PROJECT, cookieWith(token), "site", clientIp);

  test("auth not enabled or ready for the project is disabled", async () => {
    const manager = resolveManager(async () => null, () => undefined);
    expect(await manager.resolveSession(PROJECT, cookieWith("t"), "site")).toBe("disabled");
    await manager.close();
  });

  test("no session cookie is anonymous, without charging the bucket or looking up", async () => {
    let looked = 0;
    const manager = resolveManager(async () => {
      looked += 1;
      return null;
    });
    expect(await manager.resolveSession(PROJECT, null, "site")).toBe("anonymous");
    expect(looked).toBe(0);
    await manager.close();
  });

  test("a lookup is cached for the TTL and bumped; after it the token is looked up again", async () => {
    let now = 1_000_000;
    let looked = 0;
    const manager = resolveManager(
      async () => {
        looked += 1;
        return { session: { id: "s1", expiresAt: new Date(now + 3600_000) }, user: USER };
      },
      () => READY_ROW,
      () => now,
    );
    const first = await resolved(manager, "token-1");
    const second = await resolved(manager, "token-1");
    expect(first).toMatchObject({ userId: "u1", sessionId: "s1", emailVerified: true });
    expect(second).toEqual(first);
    expect(looked).toBe(1); // cached

    // Age the clock past the TTL: the same token is resolved again.
    now += SESSION_CACHE_TTL_MS + 1;
    expect(await resolved(manager, "token-1")).toMatchObject({ userId: "u1" });
    expect(looked).toBe(2);
    await manager.close();
  });

  test("a cached session is not returned after its own expiresAt", async () => {
    let now = 1_000_000;
    let looked = 0;
    const manager = resolveManager(
      async () => {
        looked += 1;
        if (now >= 1_001_000) return null;
        return { session: { id: "s1", expiresAt: new Date(1_001_000) }, user: USER };
      },
      () => READY_ROW,
      () => now,
    );
    expect(await resolved(manager, "expiring-token")).toMatchObject({ userId: "u1" });
    now += 1_001;
    expect(await resolved(manager, "expiring-token")).toBe("anonymous");
    expect(looked).toBe(2);
    await manager.close();
  });

  test("percent-encoded cookie values use the same canonical token cache key as Better Auth", async () => {
    let looked = 0;
    const manager = resolveManager(async () => {
      looked += 1;
      return { session: { id: "s1", expiresAt: new Date(Date.now() + 60_000) }, user: USER };
    });
    await manager.resolveSession(PROJECT, cookieWith("a%2Fb"), "site");
    await manager.resolveSession(PROJECT, cookieWith("a/b"), "site");
    expect(looked).toBe(1);
    await manager.close();
  });

  test("quoted and unquoted percent-encoded cookies share the canonical session token", async () => {
    let looked = 0;
    const manager = resolveManager(async () => {
      looked += 1;
      return { session: { id: "s1", expiresAt: new Date(Date.now() + 60_000) }, user: USER };
    });
    await manager.resolveSession(PROJECT, cookieWith('"a%2Fb"'), "site");
    await manager.resolveSession(PROJECT, cookieWith("a/b"), "site");
    expect(looked).toBe(1);
    await manager.close();
  });

  test("a null lookup is anonymous (and cached)", async () => {
    let looked = 0;
    const manager = resolveManager(async () => {
      looked += 1;
      return null;
    });
    expect(await resolved(manager, "token-x")).toBe("anonymous");
    expect(await resolved(manager, "token-x")).toBe("anonymous");
    expect(looked).toBe(1);
    await manager.close();
  });

  test("an empty per-project bucket answers unavailable without a lookup (fail closed)", async () => {
    let looked = 0;
    const manager = resolveManager(async () => {
      looked += 1;
      return { session: { id: "s", expiresAt: new Date(Date.now() + 60_000) }, user: USER };
    });
    // The project budget is 50 requests per second: 50 distinct tokens drain it; the 51st is refused.
    for (let i = 0; i < 50; i++) expect(await resolved(manager, `token-${i}`, `203.0.${Math.floor(i / 256)}.${i % 256}`)).toMatchObject({ userId: "u1" });
    expect(looked).toBe(50);
    expect(await resolved(manager, "token-51", "203.0.1.51")).toBe("unavailable");
    expect(looked).toBe(50); // nothing was looked up
    await manager.close();
  });

  test("session lookups charge the gateway-derived client bucket before the project bucket", async () => {
    let looked = 0;
    const manager = resolveManager(async () => {
      looked += 1;
      return { session: { id: "s", expiresAt: new Date(Date.now() + 60_000) }, user: USER };
    });
    for (let i = 0; i < 10; i++) {
      expect(await manager.resolveSession(PROJECT, cookieWith(`client-${i}`), "site", "203.0.113.41")).toMatchObject({ userId: "u1" });
    }
    expect(await manager.resolveSession(PROJECT, cookieWith("client-over-limit"), "site", "203.0.113.41")).toBe("unavailable");
    expect(looked).toBe(10);
    await manager.close();
  });

  test("fresh cache hits bypass both buckets while misses for that client remain throttled", async () => {
    let now = 1_000_000;
    let looked = 0;
    const manager = resolveManager(
      async () => {
        looked += 1;
        return { session: { id: "s", expiresAt: new Date(now + 60_000) }, user: USER };
      },
      () => READY_ROW,
      () => now,
    );
    const client = "203.0.113.60";
    const first = await manager.resolveSession(PROJECT, cookieWith("hot-token"), "site", client);
    expect(first).toMatchObject({ userId: "u1" });
    expect(looked).toBe(1);
    for (let i = 0; i < 25; i++) {
      expect(await manager.resolveSession(PROJECT, cookieWith("hot-token"), "site", client)).toEqual(first);
    }
    expect(looked).toBe(1); // repeated hits did not spend the client's budget
    // The first miss spent one of ten tokens; nine more distinct lookups fit, the tenth is refused.
    for (let i = 0; i < 9; i++) {
      expect(await manager.resolveSession(PROJECT, cookieWith(`miss-${i}`), "site", client)).toMatchObject({ userId: "u1" });
    }
    expect(looked).toBe(10);
    expect(await manager.resolveSession(PROJECT, cookieWith("miss-over"), "site", client)).toBe("unavailable");
    expect(looked).toBe(10);
    await manager.close();
  });

  test("cookie spellings accepted by Better Auth share one SSR cache key", async () => {
    let now = 1_000_000;
    let looked = 0;
    const manager = resolveManager(
      async () => {
        looked += 1;
        return { session: { id: "s", expiresAt: new Date(now + 60_000) }, user: USER };
      },
      () => READY_ROW,
      () => now,
    );
    const name = "__Host-mf_auth.session_token";
    const encoded = encodeURIComponent("session/token");
    const acceptedSpellings = [
      `${name}=${encoded}`,
      // better-call treats an opening quote as a quoted value and strips the last byte even
      // without a matching quote, then percent-decodes the resulting value.
      `${name}="${encoded}x`,
      // Better Auth uses the first duplicate cookie name.
      `${name}=${encoded}; ${name}=different-session`,
    ];

    for (const cookie of acceptedSpellings) {
      expect(await manager.resolveSession(PROJECT, cookie, "site", "203.0.113.61")).toMatchObject({ userId: "u1" });
    }
    expect(looked).toBe(1);
    await manager.close();
  });

  test("cache is bounded process-wide, evicts least recently used entries, and keeps the per-project bound", async () => {
    let now = 1_000_000;
    const looked = new Map<string, number>();
    const manager = resolveManager(
      async (projectId, headers) => {
        const token = (headers.get("cookie") ?? "").split("=")[1] ?? "";
        const key = `${projectId}:${token}`;
        looked.set(key, (looked.get(key) ?? 0) + 1);
        return { session: { id: token, expiresAt: new Date(now + 60_000) }, user: USER };
      },
      () => READY_ROW,
      () => now,
      { maxEntries: 3 },
    );
    const OTHER = "prj_00000000-0000-4000-8000-000000000001";
    const call = (projectId: string, token: string) =>
      manager.resolveSession(projectId, cookieWith(token), "site", "203.0.113.70");
    await call(PROJECT, "a1");
    await call(PROJECT, "a2");
    await call(OTHER, "b1");
    expect(manager.sessionCacheSize).toBe(3);
    await call(PROJECT, "a1"); // touch: a2 is now the global LRU
    await call(OTHER, "b2"); // evicts a2
    expect(manager.sessionCacheSize).toBe(3);
    await call(PROJECT, "a2");
    expect(looked.get(`${PROJECT}:a2`)).toBe(2);
    await call(PROJECT, "a1");
    expect(looked.get(`${PROJECT}:a1`)).toBe(1);
    await manager.close();

    // Per-project bound with the default process-wide cap: one more than SESSION_CACHE_MAX entries.
    let now2 = 2_000_000;
    let perProjectLookups = 0;
    const manager2 = resolveManager(
      async () => {
        perProjectLookups += 1;
        return { session: { id: "s", expiresAt: new Date(now2 + 60_000) }, user: USER };
      },
      () => READY_ROW,
      () => now2,
    );
    for (let i = 0; i <= SESSION_CACHE_MAX; i++) {
      now2 += 200; // refill the buckets without waiting
      await manager2.resolveSession(PROJECT, cookieWith(`project-${i}`), "site", "203.0.113.80");
    }
    expect(manager2.sessionCacheSize).toBe(SESSION_CACHE_MAX);
    expect(perProjectLookups).toBe(SESSION_CACHE_MAX + 1);
    now2 += 200;
    await manager2.resolveSession(PROJECT, cookieWith("project-0"), "site", "203.0.113.80");
    expect(perProjectLookups).toBe(SESSION_CACHE_MAX + 2); // evicted, looked up again
    now2 += 200;
    await manager2.resolveSession(PROJECT, cookieWith(`project-${SESSION_CACHE_MAX}`), "site", "203.0.113.80");
    expect(perProjectLookups).toBe(SESSION_CACHE_MAX + 2); // newest entry still cached
    await manager2.close();
  });

  test("expired entries, retired projects and invalidations release data; late lookups cannot repopulate", async () => {
    let now = 1_000_000;
    let looked = 0;
    let row: ProjectAuthRow | undefined = READY_ROW;
    let gate: ((value: Lookup | null) => void) | undefined;
    let hold = false;
    const manager = resolveManager(
      async () => {
        looked += 1;
        if (hold) {
          hold = false;
          return new Promise<Lookup | null>((resolve) => {
            gate = resolve;
          });
        }
        return { session: { id: "s", expiresAt: new Date(now + 60_000) }, user: USER };
      },
      () => row,
      () => now,
    );

    await manager.resolveSession(PROJECT, cookieWith("expiring"), "site", "203.0.113.90");
    expect(manager.sessionCacheSize).toBe(1);
    now += SESSION_CACHE_TTL_MS + 1;
    await manager.sweepIdle();
    expect(manager.sessionCacheSize).toBe(0);

    // Disabling auth drops the project's cached resolutions.
    now += 200;
    await manager.resolveSession(PROJECT, cookieWith("disabled-drop"), "site", "203.0.113.90");
    expect(manager.sessionCacheSize).toBe(1);
    row = { enabled: false, state: "ready" } as ProjectAuthRow;
    expect(await manager.resolveSession(PROJECT, cookieWith("disabled-drop"), "site", "203.0.113.90")).toBe("disabled");
    expect(manager.sessionCacheSize).toBe(0);
    row = READY_ROW;
    now += 200;
    await manager.resolveSession(PROJECT, cookieWith("disabled-drop"), "site", "203.0.113.90");
    expect(looked).toBe(3);

    // Explicit retirement drops the cache too.
    await manager.retire(PROJECT);
    expect(manager.sessionCacheSize).toBe(0);
    now += 200;
    await manager.resolveSession(PROJECT, cookieWith("disabled-drop"), "site", "203.0.113.90");
    expect(looked).toBe(4);

    // A lookup that finishes after retirement must not write its stale result back.
    hold = true;
    const inFlight = manager.resolveSession(PROJECT, cookieWith("late"), "site", "203.0.113.90");
    await Promise.resolve();
    expect(gate).toBeDefined();
    await manager.retire(PROJECT);
    gate?.({ session: { id: "late", expiresAt: new Date(now + 60_000) }, user: { ...USER, id: "late-user" } });
    expect(await inFlight).toMatchObject({ userId: "late-user" });
    expect(manager.sessionCacheSize).toBe(0);
    now += 200;
    const after = await manager.resolveSession(PROJECT, cookieWith("late"), "site", "203.0.113.90");
    expect(after).toMatchObject({ userId: "u1" });
    expect(looked).toBe(6);
    await manager.close();
  });
});
