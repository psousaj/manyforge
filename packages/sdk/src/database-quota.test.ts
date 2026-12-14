import { afterEach, expect, test } from "bun:test";
import { fakeAppDatabaseAdmin, setup, createProject, type Env } from "@manyforge/server/test-support";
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
