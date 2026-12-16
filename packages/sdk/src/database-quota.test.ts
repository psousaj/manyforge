import { afterEach, expect, test } from "bun:test";
import { FAKE_APP_DATABASE_PASSWORD, fakeAppDatabaseAdmin, setup, createProject, type Env } from "@manyforge/server/test-support";
import { createClient } from "./index";
import { BASE_URL, inProcessFetch } from "./test-support";

const DEFAULT_DATABASE_QUOTA_BYTES = 1024 ** 3;
let env: Env | undefined;

afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

test("SDK changes a project database quota through the operator route", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage) });
  const project = await createProject(env);
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  await client.createDatabase(project.id);
  const updated = await client.setDatabaseQuota(project.id, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);
  expect(updated.production?.quotaBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES * 2);
});

test("SDK rejects malformed quota values before making a request", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage) });
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  await expect(client.setDatabaseQuota("prj_00000000-0000-4000-8000-000000000000", "production", 1)).rejects.toMatchObject({
    code: "invalid_argument",
  });
});

test("SDK returns the 202 rotation view with top-level state, per-scope convergence and measurement staleness", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage), hosting: {} });
  const project = await createProject(env);
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });

  const created = await client.createDatabase(project.id);
  expect(created.state).toBeUndefined();
  expect(created.production).toMatchObject({ state: "ready", convergence: "not_running", measurementStale: true });

  // The credential rotation completes but the workload does not adopt it: the API answers 202 and the SDK
  // must keep the top-level `state: "converging"`, not turn it into an error or drop it.
  env.hosting!.supervisor.recycleProduction = async () => ({ ok: false, reason: "closed" });
  const rotated = await client.rotateDatabasePassword(project.id, "production");
  expect(rotated.state).toBe("converging");
  expect(rotated.production).toMatchObject({ state: "ready", convergence: "not_running", measurementStale: true });
  expect(JSON.stringify(rotated)).not.toContain(FAKE_APP_DATABASE_PASSWORD);

  // Read-only polling is the documented follow-up; it reports convergence and never the credential.
  const status = await client.getDatabase(project.id);
  expect(status.state).toBeUndefined();
  expect(status.production).toMatchObject({ state: "ready", convergence: "not_running", measurementStale: true });
  expect(JSON.stringify(status)).not.toContain(FAKE_APP_DATABASE_PASSWORD);
});
