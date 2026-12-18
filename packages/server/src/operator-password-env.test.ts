/**
 * `MANYFORGE_OPERATOR_PASSWORD` end to end: the configuration hashes the plain password at startup and the running server
 * (dashboard login and the OAuth consent page) accepts exactly that password, with the hash env still working as before.
 * Config-level rules (bounds, both set, empty values, no plaintext retained) are in `mcp-config.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "./config";
import { authorizedClient } from "./mcp-test-support";
import { MGMT, OPERATOR_PASSWORD, operatorPasswordHash, setup, type Env } from "./test-support";

const BASE_ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: MGMT,
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
};
const ORIGIN = `https://${MGMT}`;
const DASH = { "content-type": "application/json", origin: ORIGIN, "x-manyforge-dashboard": "1" };

let env: Env | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

const dashboardLogin = (e: Env, password: string) =>
  e.server.fetch(
    new Request(`http://${MGMT}/dashboard/api/session`, { method: "POST", headers: DASH, body: JSON.stringify({ password }) }),
    { requestIP: () => ({ address: "203.0.113.9" }) },
  );

describe("MANYFORGE_OPERATOR_PASSWORD", () => {
  test("the dashboard login accepts the configured plain password and refuses others", async () => {
    const mcp = loadConfig({ ...BASE_ENV, MANYFORGE_OPERATOR_PASSWORD: OPERATOR_PASSWORD }).mcp;
    expect(mcp).toBeDefined();
    env = await setup({ ...(mcp !== undefined ? { mcp } : {}) });
    const wrong = await dashboardLogin(env, `${OPERATOR_PASSWORD}!`);
    expect(wrong.status).toBe(401);
    const ok = await dashboardLogin(env, OPERATOR_PASSWORD);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain("__Host-mf_dash=");
  });

  test("the OAuth consent page accepts the configured plain password: a client connects and calls /v1 tools", async () => {
    const mcp = loadConfig({ ...BASE_ENV, MANYFORGE_OPERATOR_PASSWORD: OPERATOR_PASSWORD }).mcp;
    env = await setup({ ...(mcp !== undefined ? { mcp } : {}) });
    const { client } = await authorizedClient(env);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });

  test("the hash env keeps working: the same login against a hash made by hash-password's parameters", async () => {
    const mcp = loadConfig({ ...BASE_ENV, MANYFORGE_OPERATOR_PASSWORD_HASH: await operatorPasswordHash() }).mcp;
    expect(mcp).toBeDefined();
    env = await setup({ ...(mcp !== undefined ? { mcp } : {}) });
    expect((await dashboardLogin(env, OPERATOR_PASSWORD)).status).toBe(200);
    expect((await dashboardLogin(env, "another password entirely")).status).toBe(401);
  });

  test("with both variables empty the server starts with the dashboard and OAuth off", async () => {
    const config = loadConfig({ ...BASE_ENV, MANYFORGE_OPERATOR_PASSWORD: "", MANYFORGE_OPERATOR_PASSWORD_HASH: "" });
    expect(config.mcp).toBeUndefined();
    env = await setup({});
    expect((await dashboardLogin(env, OPERATOR_PASSWORD)).status).toBe(404);
    const oauth = await env.server.fetch(new Request(`http://${MGMT}/.well-known/oauth-authorization-server`));
    expect(oauth.status).toBe(404);
  });
});
