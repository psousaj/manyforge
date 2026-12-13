import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setup, type Env } from "@manyforge/server/test-support";
import { createClient, ManyForgeApiError, ManyForgeClientError, type ManyForgeClient } from "./index";
import { BASE_URL, inProcessFetch } from "./test-support";

const WWW = "www.cliente.com.br";
const APEX = "cliente.com.br";

let env: Env;
let admin: ManyForgeClient;
let projectId: string;
beforeEach(async () => {
  env = await setup({ domains: {} });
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
const tick = () => void (env.clock.now += 6_000);
async function activate(hostname: string): Promise<void> {
  const added = await admin.addDomain(projectId, { hostname });
  env.domains!.verifier.publish(hostname, added.dnsInstructions.find((i) => i.type === "TXT")!.value.replace("mf-verify=", ""));
  tick();
  expect((await admin.verifyDomain(projectId, hostname)).state).toBe("verifying");
  env.domains!.provider.set(hostname, "active", "active");
  tick();
  expect((await admin.verifyDomain(projectId, hostname)).state).toBe("active");
}

describe("addDomain, verifyDomain, getDomain, listDomains", () => {
  test("the whole lifecycle as typed objects", async () => {
    const added = await admin.addDomain(projectId, { hostname: "WWW.Cliente.com.br" });
    expect(added).toMatchObject({ hostname: WWW, state: "pending_verification", mode: "serve", primary: true, providerStatus: null, sslStatus: null, verifiedAt: null });
    expect(added.url).toBeUndefined();
    expect(added.dnsInstructions.map((i) => [i.type, i.purpose])).toEqual([["TXT", "verification"], ["CNAME", "routing"]]);
    expect(added.authCallbackUrls).toMatchObject({ google: `https://${WWW}/api/auth/callback/google` });
    expect(await admin.listDomains(projectId)).toEqual([added]);
    expect(await admin.getDomain(projectId, WWW)).toEqual(added);

    env.domains!.verifier.publish(WWW, added.dnsInstructions[0]!.value.replace("mf-verify=", ""));
    tick();
    const verifying = await admin.verifyDomain(projectId, WWW);
    expect(verifying.state).toBe("verifying");
    expect(verifying.dnsInstructions.map((i) => i.type)).toEqual(["CNAME"]);
    env.domains!.provider.set(WWW, "active", "active");
    tick();
    const active = await admin.verifyDomain(projectId, WWW);
    expect(active).toMatchObject({ state: "active", url: `https://${WWW}/`, providerStatus: "active", sslStatus: "active" });
    expect(active.activatedAt).not.toBeNull();
  });

  test("a failed domain carries its fixed reason", async () => {
    const other = (await admin.createProject()).id;
    const first = await admin.addDomain(projectId, { hostname: WWW });
    const second = await admin.addDomain(other, { hostname: WWW });
    env.domains!.verifier.publish(WWW, second.dnsInstructions[0]!.value.replace("mf-verify=", ""));
    tick();
    await admin.verifyDomain(other, WWW);
    const lost = await admin.getDomain(projectId, WWW);
    expect(lost).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere", dnsInstructions: [] });
    expect(first.failureReason).toBeUndefined();
  });

  test("a secondary domain redirects to the active primary", async () => {
    await activate(WWW);
    await activate(APEX);
    expect(await admin.getDomain(projectId, APEX)).toMatchObject({ mode: "redirect", primary: false, redirectsTo: WWW });
    const swapped = await admin.updateDomain(projectId, APEX, { primary: true });
    expect(swapped).toMatchObject({ primary: true, mode: "serve" });
    expect((await admin.getDomain(projectId, WWW)).redirectsTo).toBe(APEX);
  });

  test("mode redirect and primary options are passed through", async () => {
    await admin.addDomain(projectId, { hostname: WWW, mode: "serve" });
    expect(await admin.addDomain(projectId, { hostname: APEX, mode: "redirect" })).toMatchObject({ primary: false, mode: "redirect" });
    expect((await failure(() => admin.addDomain(projectId, { hostname: "loja.cliente.com.br", primary: true }))) as ManyForgeApiError).toMatchObject({ status: 409, code: "primary_exists" });
  });

  test("removeDomain deletes; a second call is a typed 404", async () => {
    await activate(WWW);
    await admin.removeDomain(projectId, WWW);
    expect(await admin.listDomains(projectId)).toEqual([]);
    expect(await failure(() => admin.removeDomain(projectId, WWW))).toMatchObject({ status: 404, code: "domain_not_found" });
  });
});

describe("typed errors and argument checks", () => {
  test("server refusals are ManyForgeApiError with the fixed code", async () => {
    expect(await failure(() => admin.addDomain(projectId, { hostname: "not a host" }))).toMatchObject({ status: 422, code: "invalid_hostname" });
    expect(await failure(() => admin.addDomain(projectId, { hostname: "forge-sites.example" }))).toMatchObject({ status: 422, code: "reserved_hostname" });
    await activate(WWW);
    const other = (await admin.createProject()).id;
    expect(await failure(() => admin.addDomain(other, { hostname: WWW }))).toMatchObject({ status: 409, code: "domain_taken" });
    expect(await failure(() => admin.getDomain(projectId, "www.unknown.com.br"))).toBeInstanceOf(ManyForgeApiError);
  });

  test("a project token cannot reach another project's domains (404, like an unknown project)", async () => {
    const mine = await admin.createProject();
    const other = await admin.createProject();
    const asMine = createClient({ baseUrl: BASE_URL, token: mine.token, fetch: inProcessFetch(env) });
    expect(await failure(() => asMine.listDomains(other.id))).toMatchObject({ status: 404, code: "project_not_found" });
    expect(await failure(() => asMine.addDomain(other.id, { hostname: WWW }))).toMatchObject({ status: 404, code: "project_not_found" });
    expect(await asMine.listDomains(mine.id)).toEqual([]);
    expect((await asMine.addDomain(mine.id, { hostname: WWW })).state).toBe("pending_verification"); // a project token may add its own
    expect(await admin.listDomains(other.id)).toEqual([]);
  });

  test("arguments are checked before any request is made", async () => {
    const calls = inProcessFetch(env);
    const client = createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: calls });
    for (const run of [
      () => client.addDomain("bad id", { hostname: WWW }),
      () => client.addDomain(projectId, { hostname: 5 as never }),
      () => client.addDomain(projectId, { hostname: WWW, mode: "proxy" as never }),
      () => client.addDomain(projectId, { hostname: WWW, primary: "yes" as never }),
      () => client.verifyDomain(projectId, "a/b"),
      () => client.verifyDomain(projectId, "x"),
      () => client.getDomain(projectId, "../../v1/projects"),
      () => client.getDomain(projectId, `${"a".repeat(254)}.com`),
      () => client.removeDomain(projectId, "www.cliente.com.br?x=1"),
      () => client.updateDomain(projectId, WWW, {}),
      () => client.updateDomain(projectId, WWW, { primary: 1 as never }),
    ]) {
      expect(await failure(run)).toBeInstanceOf(ManyForgeClientError);
    }
    expect(calls.requests).toEqual([]);
  });

  test("without domain settings the server answers 503 domains_unavailable", async () => {
    const plain = await setup();
    try {
      const client = createClient({ baseUrl: BASE_URL, token: plain.adminToken, fetch: inProcessFetch(plain) });
      const id = (await client.createProject()).id;
      expect(await failure(() => client.listDomains(id))).toMatchObject({ status: 503, code: "domains_unavailable" });
    } finally {
      await plain.cleanup();
    }
  });
});
