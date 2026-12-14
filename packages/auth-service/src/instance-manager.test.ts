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
): AuthInstanceManager {
  return new AuthInstanceManager({
    store: { get, listProviders: () => [] } as unknown as Pick<ProjectAuthStore, "get" | "listProviders">,
    provisioner: { getProjectSecret: () => "secret", getRuntimeConnectionString: () => "postgres://x" },
    crypto: createAuthCrypto({ masterKey: new Uint8Array(32).fill(1) }),
    siteOrigin: () => `https://prj-00000000-0000-4000-8000-000000000000.example`,
    env: {},
    sessionLookup: lookup,
    clock,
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
  const resolved = (manager: AuthInstanceManager, token: string) => manager.resolveSession(PROJECT, cookieWith(token), "site");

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
      return { session: { id: "s", expiresAt: new Date() }, user: USER };
    });
    // The project budget is 50 requests per second: 50 distinct tokens drain it; the 51st is refused.
    for (let i = 0; i < 50; i++) expect(await resolved(manager, `token-${i}`)).toMatchObject({ userId: "u1" });
    expect(looked).toBe(50);
    expect(await resolved(manager, "token-51")).toBe("unavailable");
    expect(looked).toBe(50); // nothing was looked up
    await manager.close();
  });
});
