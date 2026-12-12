import { describe, expect, test } from "bun:test";
import type { ProjectAuthStore } from "@manyforge/storage";
import { createAuthCrypto } from "./crypto";
import { AuthInstanceManager, MIN_AVAILABLE_CONNECTIONS, MAX_INSTANCES, POOL_MAX, requiredMaxConnections } from "./instance-manager";

function make(env: Record<string, string | undefined>): AuthInstanceManager {
  return new AuthInstanceManager({
    store: { get: () => undefined, listProviders: () => [] } as unknown as Pick<ProjectAuthStore, "get" | "listProviders">,
    provisioner: { getProjectSecret: () => undefined, getRuntimeConnectionString: () => undefined },
    crypto: createAuthCrypto({ masterKey: new Uint8Array(32).fill(1) }),
    siteOrigin: () => undefined,
    env,
  });
}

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
});
