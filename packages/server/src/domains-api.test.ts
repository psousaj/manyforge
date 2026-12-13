/**
 * The custom-domain REST routes, end to end through `server.fetch` over the real stores, service and routing table, with a
 * fake provider and a fake DNS lookup: authorization, validation, the lifecycle as a client sees it, and what a response
 * never contains.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { api, call, createProject, MGMT, setup, CNAME_TARGET, type Env } from "./test-support";
import { ProviderError } from "./domains/provider";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function start(options: NonNullable<Parameters<typeof setup>[0]>["domains"] = {}): Promise<Env> {
  env = await setup({ domains: options });
  return env;
}

const domains = (id: string) => `/v1/projects/${id}/domains`;
const tokenOf = (reply: { json: any }) => reply.json.dnsInstructions.find((i: any) => i.type === "TXT").value.replace("mf-verify=", "") as string;
/** Lets the verify throttle pass. */
const wait = (e: Env, ms = 6_000) => void (e.clock.now += ms);

async function addAndActivate(e: Env, id: string, token: string, hostname: string): Promise<void> {
  const added = await api(e.server, domains(id), token, "POST", { hostname });
  expect([200, 201]).toContain(added.status);
  e.domains!.verifier.publish(hostname, tokenOf(added));
  wait(e);
  expect((await api(e.server, `${domains(id)}/${hostname}/verify`, token, "POST")).json.state).toBe("verifying");
  e.domains!.provider.set(hostname, "active", "active");
  wait(e);
  expect((await api(e.server, `${domains(id)}/${hostname}/verify`, token, "POST")).json.state).toBe("active");
}

describe("availability", () => {
  test("without domain settings every route answers 503 domains_unavailable, after authentication", async () => {
    env = await setup();
    const { id, token } = await createProject(env);
    for (const [method, path, body] of [
      ["POST", domains(id), { hostname: "www.cliente.com.br" }],
      ["GET", domains(id), undefined],
      ["GET", `${domains(id)}/www.cliente.com.br`, undefined],
      ["POST", `${domains(id)}/www.cliente.com.br/verify`, undefined],
      ["PATCH", `${domains(id)}/www.cliente.com.br`, { primary: true }],
      ["DELETE", `${domains(id)}/www.cliente.com.br`, undefined],
    ] as const) {
      const reply = await api(env.server, path, token, method, body);
      expect([reply.status, reply.json?.error?.code]).toEqual([503, "domains_unavailable"]);
      expect((await api(env.server, path, undefined, method, body)).status).toBe(401);
    }
  });
});

describe("authorization", () => {
  test("every route needs a token (401) and a token of that project (a foreign project is the same 404 as an unknown one)", async () => {
    const e = await start();
    const a = await createProject(e);
    const b = await createProject(e);
    const calls = [
      ["POST", domains(a.id), { hostname: "www.cliente.com.br" }],
      ["GET", domains(a.id), undefined],
      ["GET", `${domains(a.id)}/www.cliente.com.br`, undefined],
      ["POST", `${domains(a.id)}/www.cliente.com.br/verify`, undefined],
      ["PATCH", `${domains(a.id)}/www.cliente.com.br`, { primary: true }],
      ["DELETE", `${domains(a.id)}/www.cliente.com.br`, undefined],
    ] as const;
    for (const [method, path, body] of calls) {
      expect((await api(e.server, path, undefined, method, body)).status).toBe(401);
      expect((await api(e.server, path, "mfk_not-a-real-token", method, body)).status).toBe(401);
      const foreign = await api(e.server, path, b.token, method, body);
      const unknownId = path.replace(a.id, "prj_00000000-0000-4000-8000-000000000000");
      const unknown = await api(e.server, unknownId, e.adminToken, method, body);
      expect([foreign.status, foreign.json.error.code]).toEqual([404, "project_not_found"]);
      expect([unknown.status, unknown.json.error.code]).toEqual([404, "project_not_found"]);
    }
    // Nothing was created by the refused calls.
    expect((await api(e.server, domains(a.id), a.token)).json).toEqual({ domains: [] });
  });

  test("a project token may add domains to its own project; an admin token may act on any project", async () => {
    const e = await start();
    const a = await createProject(e);
    expect((await api(e.server, domains(a.id), a.token, "POST", { hostname: "www.cliente.com.br" })).status).toBe(201);
    expect((await api(e.server, domains(a.id), e.adminToken, "POST", { hostname: "www.outro.com.br" })).status).toBe(201);
  });

  test("another project cannot read, verify, change or remove a domain it does not own", async () => {
    const e = await start();
    const a = await createProject(e);
    const b = await createProject(e);
    await api(e.server, domains(a.id), a.token, "POST", { hostname: "www.cliente.com.br" });
    await api(e.server, domains(b.id), b.token, "POST", { hostname: "www.cliente.com.br" }); // B's own pending claim of the same name
    for (const [method, body] of [["GET", undefined], ["POST", undefined], ["PATCH", { primary: false }], ["DELETE", undefined]] as const) {
      const path = method === "POST" ? `${domains(b.id)}/www.outro.com.br/verify` : `${domains(b.id)}/www.outro.com.br`;
      const reply = await api(e.server, path, b.token, method, body);
      expect([reply.status, reply.json?.error?.code]).toEqual([404, "domain_not_found"]);
    }
    expect((await api(e.server, `${domains(a.id)}/www.cliente.com.br`, a.token)).json.state).toBe("pending_verification");
  });
});

describe("POST /domains", () => {
  test("201 with the pending claim, the ordered DNS instructions and the callback URLs of the primary", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const reply = await api(e.server, domains(id), token, "POST", { hostname: "WWW.Cliente.com.br" });
    expect(reply.status).toBe(201);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(reply.json).toMatchObject({
      hostname: "www.cliente.com.br",
      state: "pending_verification",
      mode: "serve",
      primary: true,
      providerStatus: null,
      sslStatus: null,
      verifiedAt: null,
    });
    expect(reply.json.url).toBeUndefined();
    expect(reply.json.failureReason).toBeUndefined();
    expect(reply.json.dnsInstructions).toEqual([
      expect.objectContaining({ type: "TXT", name: "_manyforge.www.cliente.com.br", purpose: "verification", required: true, value: expect.stringMatching(/^mf-verify=[0-9a-f]{32}$/) }),
      expect.objectContaining({ type: "CNAME", name: "www.cliente.com.br", value: CNAME_TARGET, purpose: "routing", required: true }),
    ]);
    expect(reply.json.authCallbackUrls.google).toBe("https://www.cliente.com.br/api/auth/callback/google");
    expect(e.domains!.provider.calls).toEqual([]); // nothing is created at the provider before the proof
    expect(new Date(reply.json.createdAt).toString()).not.toBe("Invalid Date");
  });

  test("repeating it is 200 and returns the same claim and token", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const first = await api(e.server, domains(id), token, "POST", { hostname: "www.cliente.com.br" });
    const again = await api(e.server, domains(id), token, "POST", { hostname: "www.cliente.com.br" });
    expect(again.status).toBe(200);
    expect(tokenOf(again)).toBe(tokenOf(first));
  });

  test("mode redirect adds a non-primary domain, mode serve asks for the primary", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await api(e.server, domains(id), token, "POST", { hostname: "www.cliente.com.br", mode: "serve" });
    const redirect = await api(e.server, domains(id), token, "POST", { hostname: "cliente.com.br", mode: "redirect" });
    expect(redirect.json).toMatchObject({ mode: "redirect", primary: false });
    expect(redirect.json.authCallbackUrls).toBeUndefined();
    const second = await api(e.server, domains(id), token, "POST", { hostname: "loja.cliente.com.br", mode: "serve" });
    expect([second.status, second.json.error.code]).toEqual([409, "primary_exists"]);
  });

  test("422 invalid_hostname and reserved_hostname, 409 domain_taken, 429 domain_limit", async () => {
    const e = await start({ maxPerProject: 2 });
    const a = await createProject(e);
    const b = await createProject(e);
    for (const hostname of ["not a host", "*.cliente.com.br", "www.cliente.com.br:443", "www.cliente.com.br.", "10.0.0.1"]) {
      const reply = await api(e.server, domains(a.id), a.token, "POST", { hostname });
      expect([reply.status, reply.json.error.code]).toEqual([422, "invalid_hostname"]);
      expect(reply.text).not.toContain(hostname); // nothing from the request is echoed back
    }
    for (const hostname of ["forge-sites.example", "prj-11111111-2222-4333-8444-555555555555.forge-sites.example", MGMT, CNAME_TARGET, "x.forge-previews.example"]) {
      const reply = await api(e.server, domains(a.id), a.token, "POST", { hostname });
      expect([reply.status, reply.json.error.code]).toEqual([422, "reserved_hostname"]);
    }
    await addAndActivate(e, a.id, a.token, "www.cliente.com.br");
    const taken = await api(e.server, domains(b.id), b.token, "POST", { hostname: "www.cliente.com.br" });
    expect([taken.status, taken.json.error.code]).toEqual([409, "domain_taken"]);
    await api(e.server, domains(a.id), a.token, "POST", { hostname: "cliente.com.br" });
    const limit = await api(e.server, domains(a.id), a.token, "POST", { hostname: "loja.cliente.com.br" });
    expect([limit.status, limit.json.error.code, limit.json.error.details]).toEqual([429, "domain_limit", { scope: "project" }]);
  });

  test("body validation: JSON object only, known fields only, right types", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const bad = async (body: unknown, status: number) => expect((await api(e.server, domains(id), token, "POST", body)).status).toBe(status);
    await bad({}, 400);
    await bad({ hostname: 5 }, 400);
    await bad({ hostname: "www.cliente.com.br", extra: 1 }, 400);
    await bad({ hostname: "www.cliente.com.br", mode: "proxy" }, 400);
    await bad({ hostname: "www.cliente.com.br", primary: "yes" }, 400);
    await bad({ hostname: "www.cliente.com.br", mode: "serve", primary: false }, 400);
    await bad({ hostname: "www.cliente.com.br", mode: "redirect", primary: true }, 400);
    await bad([], 400);
    const notJson = await call(e.server, MGMT, domains(id), { method: "POST", token, body: "hostname=x", headers: { "content-type": "text/plain" } });
    expect(notJson.status).toBe(415);
    const invalid = await call(e.server, MGMT, domains(id), { method: "POST", token, body: "{", headers: { "content-type": "application/json" } });
    expect([invalid.status, invalid.json.error.code]).toEqual([400, "invalid_json"]);
    expect((await api(e.server, domains(id), token)).json).toEqual({ domains: [] });
  });
});

describe("lifecycle through the API", () => {
  test("add -> verify without TXT -> publish TXT -> verifying -> active; url and routing only at the end", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const added = await api(e.server, domains(id), token, "POST", { hostname: "www.cliente.com.br" });
    const verifyPath = `${domains(id)}/www.cliente.com.br/verify`;

    const pending = await api(e.server, verifyPath, token, "POST");
    expect([pending.status, pending.json.state]).toEqual([200, "pending_verification"]);
    expect(pending.json.dnsInstructions.map((i: any) => i.type)).toEqual(["TXT", "CNAME"]);

    e.domains!.verifier.publish("www.cliente.com.br", tokenOf(added));
    wait(e);
    const verifying = await api(e.server, verifyPath, token, "POST");
    expect(verifying.json).toMatchObject({ state: "verifying", providerStatus: "pending", sslStatus: "initializing" });
    expect(verifying.json.url).toBeUndefined();
    expect(verifying.json.dnsInstructions.map((i: any) => i.type)).toEqual(["CNAME"]);
    expect(e.server.domains!.service.resolve("www.cliente.com.br")).toBeUndefined();

    e.domains!.provider.set("www.cliente.com.br", "active", "active");
    wait(e);
    const active = await api(e.server, verifyPath, token, "POST");
    expect(active.json).toMatchObject({ state: "active", url: "https://www.cliente.com.br/", providerStatus: "active", sslStatus: "active" });
    expect(e.server.domains!.service.resolve("www.cliente.com.br")).toBeDefined();
    expect((await api(e.server, `${domains(id)}/www.cliente.com.br`, token)).json.state).toBe("active");
    expect((await api(e.server, domains(id), token)).json.domains.map((d: any) => d.hostname)).toEqual(["www.cliente.com.br"]);
  });

  test("a failing provider does not fail the request: the state simply does not move", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const added = await api(e.server, domains(id), token, "POST", { hostname: "www.cliente.com.br" });
    e.domains!.verifier.publish("www.cliente.com.br", tokenOf(added));
    e.domains!.provider.failNext(new ProviderError("http", { status: 500, codes: [1000] }), 1);
    wait(e);
    const reply = await api(e.server, `${domains(id)}/www.cliente.com.br/verify`, token, "POST");
    expect([reply.status, reply.json.state]).toEqual([200, "verifying"]);
    expect(reply.text).not.toContain("1000");
    expect(reply.text).not.toContain("500");
  });

  test("the claim race over the API: the first proof wins and the loser reads failed/claimed_elsewhere", async () => {
    const e = await start();
    const a = await createProject(e);
    const b = await createProject(e);
    const first = await api(e.server, domains(a.id), a.token, "POST", { hostname: "www.cliente.com.br" });
    const second = await api(e.server, domains(b.id), b.token, "POST", { hostname: "www.cliente.com.br" });
    e.domains!.verifier.publish("www.cliente.com.br", tokenOf(second));
    await api(e.server, `${domains(b.id)}/www.cliente.com.br/verify`, b.token, "POST");
    const lost = await api(e.server, `${domains(a.id)}/www.cliente.com.br`, a.token);
    expect(lost.json).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere", dnsInstructions: [] });
    expect(tokenOf(first)).not.toBe(tokenOf(second));
  });

  test("the reconciler tick drives the same machine without any request", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const added = await api(e.server, domains(id), token, "POST", { hostname: "www.cliente.com.br" });
    e.domains!.verifier.publish("www.cliente.com.br", tokenOf(added));
    e.domains!.provider.initial = { status: "active", sslStatus: "active" };
    wait(e);
    await e.server.domains!.service.tick();
    expect((await api(e.server, `${domains(id)}/www.cliente.com.br`, token)).json.state).toBe("active");
  });

  test("responses never carry the provider's identifiers or tokens beyond the public TXT value", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await addAndActivate(e, id, token, "www.cliente.com.br");
    const reply = await api(e.server, `${domains(id)}/www.cliente.com.br`, token);
    expect(reply.text).not.toContain("cf0001");
    expect(Object.keys(reply.json).sort()).toEqual(
      ["activatedAt", "authCallbackUrls", "createdAt", "dnsInstructions", "hostname", "lastCheckedAt", "mode", "primary", "providerStatus", "sslStatus", "state", "url", "verifiedAt"].sort(),
    );
  });
});

describe("PATCH and DELETE", () => {
  test("PATCH primary promotes an active domain; the old primary redirects; an inactive domain is 409", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await addAndActivate(e, id, token, "www.cliente.com.br");
    await addAndActivate(e, id, token, "cliente.com.br");
    const pending = await api(e.server, domains(id), token, "POST", { hostname: "loja.cliente.com.br" });
    expect((await api(e.server, `${domains(id)}/loja.cliente.com.br`, token, "PATCH", { primary: true })).json.error.code).toBe("domain_not_active");
    const promoted = await api(e.server, `${domains(id)}/cliente.com.br`, token, "PATCH", { primary: true });
    expect([promoted.status, promoted.json.primary, promoted.json.mode]).toEqual([200, true, "serve"]);
    const old = await api(e.server, `${domains(id)}/www.cliente.com.br`, token);
    expect(old.json).toMatchObject({ primary: false, mode: "redirect", redirectsTo: "cliente.com.br" });
    expect(pending.status).toBe(201);
  });

  test("PATCH validation", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await addAndActivate(e, id, token, "www.cliente.com.br");
    const patch = (body: unknown) => api(e.server, `${domains(id)}/www.cliente.com.br`, token, "PATCH", body);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ primary: "yes" })).status).toBe(400);
    expect((await patch({ unknown: 1 })).status).toBe(400);
    expect((await patch({ primary: false })).json.error.code).toBe("primary_required");
    expect((await patch({ primary: true })).status).toBe(200);
  });

  test("DELETE is 204, stops serving at once and deletes the provider hostname; the primary stays while others exist", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await addAndActivate(e, id, token, "www.cliente.com.br");
    await addAndActivate(e, id, token, "cliente.com.br");
    const refused = await api(e.server, `${domains(id)}/www.cliente.com.br`, token, "DELETE");
    expect([refused.status, refused.json.error.code]).toEqual([409, "primary_in_use"]);
    const gone = await api(e.server, `${domains(id)}/cliente.com.br`, token, "DELETE");
    expect([gone.status, gone.text]).toEqual([204, ""]);
    expect(e.server.domains!.service.resolve("cliente.com.br")).toBeUndefined();
    expect(e.domains!.provider.hostnames.size).toBe(1);
    expect((await api(e.server, `${domains(id)}/cliente.com.br`, token)).status).toBe(404);
    expect((await api(e.server, `${domains(id)}/cliente.com.br`, token, "DELETE")).status).toBe(404);
    expect((await api(e.server, `${domains(id)}/www.cliente.com.br`, token, "DELETE")).status).toBe(204);
    expect(e.domains!.provider.hostnames.size).toBe(0);
  });

  test("a path that cannot be a hostname is 404 and never looked up", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    for (const bad of ["a%2Fb", "x".repeat(300), "a%20b", "%00"]) {
      const reply = await api(e.server, `${domains(id)}/${bad}`, token);
      expect([reply.status, reply.json.error.code]).toEqual([404, "domain_not_found"]);
    }
  });
});
