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
  const updated = await client.setDatabaseQuota(project.id, DEFAULT_DATABASE_QUOTA_BYTES * 2);
  expect(updated.production?.quotaBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES * 2);
});

test("SDK rejects malformed quota values before making a request", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage) });
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  await expect(client.setDatabaseQuota("prj_00000000-0000-4000-8000-000000000000", 1)).rejects.toMatchObject({
    code: "invalid_argument",
  });
});

test("SDK reads the one database (previews share it), with measurement staleness and never the password", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage), hosting: {} });
  const project = await createProject(env);
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });

  const created = await client.createDatabase(project.id);
  expect(Object.keys(created)).toEqual(["production"]);
  expect(created.production).toMatchObject({ state: "ready", measurementStale: true });
  expect(created.production).not.toHaveProperty("convergence");
  expect(JSON.stringify(created)).not.toContain(FAKE_APP_DATABASE_PASSWORD);

  const status = await client.getDatabase(project.id);
  expect(status.production).toMatchObject({ state: "ready", measurementStale: true });
  expect(JSON.stringify(status)).not.toContain(FAKE_APP_DATABASE_PASSWORD);
});

test("SDK deletes the database through the operator route; a repeat is project_not_found", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage), hosting: {} });
  const project = await createProject(env);
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  await client.createDatabase(project.id);

  await client.deleteDatabase(project.id);

  expect((await client.getDatabase(project.id)).production).toBeNull();
  await expect(client.deleteDatabase(project.id)).rejects.toMatchObject({ status: 404 });
});

test("SDK deletes a whole project with the confirmation; a repeat is project_not_found; a wrong or empty confirmation is refused", async () => {
  env = await setup({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage), hosting: {} });
  const project = await createProject(env);
  const survivor = await createProject(env);
  const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  await client.createDatabase(project.id);
  await client.createDatabase(survivor.id);

  await expect(client.deleteProject(project.id, "")).rejects.toMatchObject({ code: "invalid_argument" }); // refused before a request
  await expect(client.deleteProject(project.id, survivor.id)).rejects.toMatchObject({ status: 400, code: "confirmation_required" });
  expect((await client.getDatabase(project.id)).production).not.toBeNull();

  expect(await client.deleteProject(project.id, project.id)).toBeUndefined();
  await expect(client.getDatabase(project.id)).rejects.toMatchObject({ status: 404 });
  await expect(client.deleteProject(project.id, project.id)).rejects.toMatchObject({ status: 404, code: "project_not_found" });
  expect((await client.getDatabase(survivor.id)).production).not.toBeNull();
});

test("SDK: a project token cannot delete a project (403) and nothing is touched", async () => {
  env = await setup({ hosting: {} });
  const project = await createProject(env);
  const client = createClient({ baseUrl: BASE_URL, token: project.token, fetch: inProcessFetch(env) });
  await expect(client.deleteProject(project.id, project.id)).rejects.toMatchObject({ status: 403 });
  const operator = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  await operator.deleteProject(project.id, project.id);
});
