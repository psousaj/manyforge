/**
 * Real-PostgreSQL checks of ManyForge Data's startup rules (ADR 0009, Block 1): the capacity
 * requirement is read from the server and refuses to start when it is not met. Run with
 * `bun run test:pg`. The disposable server keeps PostgreSQL's defaults (max_connections 100), which
 * is enough for auth (85 usable) and deliberately not for auth plus data (166).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_AVAILABLE_CONNECTIONS, verifyConnectionCapacity } from "@manyforge/auth-service";
import {
  DataCapacityError,
  MIN_AVAILABLE_CONNECTIONS_WITH_DATA,
  requiredMaxConnectionsWithData,
  verifyDataConnectionCapacity,
} from "@manyforge/data-service";
import { loadConfig, startServer } from "../index";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
if (ADMIN_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL is required; use `bun run test:pg`");
}

const ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
  MANYFORGE_AUTH_DATABASE_URL: ADMIN_URL,
  MANYFORGE_AUTH_KEY: "cd".repeat(32),
};

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function root(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-data-start-")));
  await chmod(dir, 0o700);
  dirs.push(dir);
  return dir;
}

describe("connection capacity with Data", () => {
  test("the disposable server satisfies auth's requirement and not auth plus data", async () => {
    const capacity = await verifyConnectionCapacity(ADMIN_URL as string);
    expect(capacity).toEqual({ maxConnections: 100, superuserReserved: 3, reserved: 0, available: 97 });
    expect(capacity.available).toBeGreaterThanOrEqual(MIN_AVAILABLE_CONNECTIONS);

    const error = await verifyDataConnectionCapacity(ADMIN_URL as string).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataCapacityError);
    expect((error as DataCapacityError).capacity).toEqual(capacity);
    expect((error as DataCapacityError).requiredAvailable).toBe(MIN_AVAILABLE_CONNECTIONS_WITH_DATA);
    expect((error as Error).message).toContain("at least 166");
    expect((error as Error).message).toContain("superuser_reserved_connections 3");
    expect((error as Error).message).not.toContain("postgres://");
    // What an operator must configure: the usable connections plus the two reservations.
    expect(requiredMaxConnectionsWithData(capacity)).toBe(169);
  });

  test("startServer refuses to start with Data on when the capacity is too low, and binds nothing", async () => {
    const config = { ...loadConfig({ ...ENV, MANYFORGE_DATA_ENABLED: "1" }), dataRoot: await root(), listenPort: 0 };
    expect(config.dataEnabled).toBe(true);
    const outcome = await startServer(config, { print: () => undefined }).then(
      (running) => ({ started: running }),
      (error: unknown) => ({ error }),
    );
    if ("started" in outcome) await outcome.started.stop();
    expect("error" in outcome).toBe(true);
    const message = (outcome as { error: Error }).error.message;
    expect(message).toContain("ManyForge Auth plus ManyForge Data need at least 166");
    expect(message).toContain("auth 85 + data 81");
    expect(message).not.toContain(ADMIN_URL as string);
  });

  test("the same server starts with Data off (auth's requirement is met)", async () => {
    const config = { ...loadConfig(ENV), dataRoot: await root(), listenPort: 0 };
    expect(config.dataEnabled).toBeUndefined();
    const running = await startServer(config, { print: () => undefined });
    await running.stop();
  });
});
