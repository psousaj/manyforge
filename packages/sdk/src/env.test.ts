import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setup, testEnvBox, type Env } from "@manyforge/server/test-support";
import { createClient, ManyForgeApiError, ManyForgeClientError, type ManyForgeClient } from "./index";
import { BASE_URL, inProcessFetch } from "./test-support";

const CANARY = "CANARY-sdk-env-value-91c2-do-not-leak";

let env: Env;
let admin: ManyForgeClient;
let projectId: string;
beforeEach(async () => {
  env = await setup({ envBox: testEnvBox() });
  admin = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) });
  projectId = (await admin.createProject()).id;
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("did not throw");
}
const everythingAbout = (error: Error) => JSON.stringify({ n: error.name, m: error.message, s: error.stack, e: { ...error } });

describe("getEnv and updateEnv", () => {
  test("list both scopes, update one and both, and read the new view back", async () => {
    expect(await admin.getEnv(projectId)).toEqual({
      scopes: [
        { scope: "preview", revision: 0, updatedAt: null, names: [], variables: [] },
        { scope: "production", revision: 0, updatedAt: null, names: [], variables: [] },
      ],
    });
    const one = await admin.updateEnv(projectId, { scope: "production", set: { DATABASE_URL: CANARY } });
    expect(one.updated).toEqual(["production"]);
    expect(one.scopes[1]).toEqual({ scope: "production", revision: 1, updatedAt: expect.any(String), names: ["DATABASE_URL"], variables: [{ name: "DATABASE_URL", secret: true }] });
    const both = await admin.updateEnv(projectId, { scope: "both", set: { API_KEY: "test-credential" }, unset: ["DATABASE_URL"], expectedRevision: { production: 1 } });
    expect(both.updated).toEqual(["preview", "production"]);
    expect((await admin.getEnv(projectId)).scopes.map((s) => [s.scope, s.revision, s.names])).toEqual([
      ["preview", 1, ["API_KEY"]],
      ["production", 2, ["API_KEY"]],
    ]);
  });

  test("a conflict is a typed ManyForgeApiError with the current revision and no value", async () => {
    await admin.updateEnv(projectId, { scope: "production", set: { A: "1" } });
    const error = (await failure(() => admin.updateEnv(projectId, { scope: "production", set: { A: CANARY }, expectedRevision: 0 }))) as ManyForgeApiError;
    expect(error).toBeInstanceOf(ManyForgeApiError);
    expect([error.status, error.code, error.details]).toEqual([409, "env_revision_conflict", { scope: "production", current: 1 }]);
    expect(everythingAbout(error)).not.toContain("CANARY");
  });

  test("server-side validation errors carry a fixed reason and never a value or a name", async () => {
    const error = (await failure(() => admin.updateEnv(projectId, { scope: "production", set: { PORT: CANARY } }))) as ManyForgeApiError;
    expect([error.status, error.code, error.details]).toEqual([422, "invalid_env", { reason: "reserved-name" }]);
    expect(everythingAbout(error)).not.toContain("CANARY");
  });

  test("the SDK refuses malformed arguments locally, without echoing a value", async () => {
    const bad: Array<[string, () => Promise<unknown>]> = [
      ["scope", () => admin.updateEnv(projectId, { scope: "staging" as never, set: { A: CANARY } })],
      ["set value", () => admin.updateEnv(projectId, { scope: "production", set: { A: 1 as never } })],
      ["set object", () => admin.updateEnv(projectId, { scope: "production", set: [CANARY] as never })],
      ["unset", () => admin.updateEnv(projectId, { scope: "production", unset: CANARY as never })],
      ["empty", () => admin.updateEnv(projectId, { scope: "production" })],
      ["both+number", () => admin.updateEnv(projectId, { scope: "both", set: { A: CANARY }, expectedRevision: 1 as never })],
      ["one+object", () => admin.updateEnv(projectId, { scope: "production", set: { A: CANARY }, expectedRevision: { production: 1 } as never })],
      ["negative", () => admin.updateEnv(projectId, { scope: "production", set: { A: CANARY }, expectedRevision: -1 })],
      ["project id", () => admin.updateEnv("../x", { scope: "production", set: { A: CANARY } })],
    ];
    for (const [label, run] of bad) {
      const error = await failure(run);
      expect([label, error instanceof ManyForgeClientError && error.code]).toEqual([label, "invalid_argument"]);
      expect(everythingAbout(error)).not.toContain("CANARY");
    }
    expect((await admin.getEnv(projectId)).scopes[1]?.revision).toBe(0);
  });

  test("another project's token cannot reach it: 404, like any foreign project", async () => {
    const other = await admin.createProject();
    const intruder = createClient({ baseUrl: BASE_URL, token: other.token, fetch: inProcessFetch(env) });
    const error = (await failure(() => intruder.getEnv(projectId))) as ManyForgeApiError;
    expect([error.status, error.code]).toEqual([404, "project_not_found"]);
  });

  test("a malformed server answer is an invalid_response, not a silent value", async () => {
    const lying = createClient({
      baseUrl: BASE_URL,
      token: env.adminToken,
      fetch: (async () => new Response(JSON.stringify({ scopes: [{ scope: "production", revision: "x", updatedAt: null, names: [] }] }), { status: 200, headers: { "content-type": "application/json" } })) as never,
    });
    const error = await failure(() => lying.getEnv(projectId));
    expect(error instanceof ManyForgeClientError && error.code).toBe("invalid_response");
  });
});

describe("the secret flag through the SDK", () => {
  test("variables come back with their flag and the value of a non-secret one only; the object form and `secret` are sent", async () => {
    const updated = await admin.updateEnv(projectId, {
      scope: "production",
      set: { API_KEY: CANARY, PUBLIC_URL: { value: "https://example.com", secret: false }, SHOWN_TOO: { value: "x", secret: false } },
    });
    expect(updated.scopes[1]?.variables).toEqual([
      { name: "API_KEY", secret: true },
      { name: "PUBLIC_URL", secret: false, value: "https://example.com" },
      { name: "SHOWN_TOO", secret: false, value: "x" },
    ]);
    const marked = await admin.updateEnv(projectId, { scope: "production", secret: { SHOWN_TOO: true }, expectedRevision: 1 });
    expect(marked.scopes[1]?.variables?.map((v) => [v.name, v.secret, v.value])).toEqual([
      ["API_KEY", true, undefined],
      ["PUBLIC_URL", false, "https://example.com"],
      ["SHOWN_TOO", true, undefined],
    ]);
    expect(JSON.stringify(await admin.getEnv(projectId))).not.toContain("CANARY");
  });

  test("a refused flag change is a typed api error; a malformed one is refused before any request", async () => {
    await admin.updateEnv(projectId, { scope: "production", set: { A: "1" } });
    const unknown = await admin.updateEnv(projectId, { scope: "production", secret: { NOT_THERE: true } }).catch((e: unknown) => e as Error);
    expect(unknown).toBeInstanceOf(ManyForgeApiError);
    expect(unknown).toMatchObject({ status: 400, code: "invalid_request" });
    expect(everythingAbout(unknown as Error)).not.toContain("NOT_THERE");
    for (const update of [
      { scope: "production", secret: { A: false } },
      { scope: "production", set: { A: { value: "x" } } },
      { scope: "production", set: { A: { value: "x", secret: true, more: 1 } } },
      { scope: "production", secret: {} },
      { scope: "production", set: {}, secret: {} },
    ] as const) {
      const error = await admin.updateEnv(projectId, update as never).catch((e: unknown) => e as Error);
      expect([JSON.stringify(update), (error as { code?: string }).code]).toEqual([JSON.stringify(update), "invalid_argument"]);
    }
  });

  test("a server that predates the flag sends no variables: the field is simply absent", async () => {
    const old = createClient({
      baseUrl: BASE_URL,
      token: "mfk_x",
      fetch: (async () => new Response(JSON.stringify({ scopes: [{ scope: "production", revision: 1, updatedAt: null, names: ["A"] }] }), { status: 200, headers: { "content-type": "application/json" } })) as never,
    });
    const listing = await old.getEnv("prj_x");
    expect(listing.scopes[0]).toEqual({ scope: "production", revision: 1, updatedAt: null, names: ["A"] });
    expect("variables" in (listing.scopes[0] as object)).toBe(false);
  });
});
