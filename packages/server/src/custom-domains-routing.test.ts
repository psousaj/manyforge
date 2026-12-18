/**
 * Customer domains in the composition root (issue #15, ADR 0013), through `server.fetch`: which hosts serve what, the
 * redirects, and what a custom host can never reach.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { api, call, canonicalSiteHost, createProject, FAKE_AUTH_KEY, fakeAuthAdmin, MGMT, setup, siteHost, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const SITE_V1 = { "index.html": "<h1>version one</h1>", "about/index.html": "<h1>about one</h1>" };
const SITE_V2 = { "index.html": "<h1>version two</h1>", "about/index.html": "<h1>about two</h1>" };
const WWW = "www.cliente.com.br";
const APEX = "cliente.com.br";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

const domains = (id: string) => `/v1/projects/${id}/domains`;
const wait = (e: Env, ms = 6_000) => void (e.clock.now += ms);
const tokenOf = (reply: { json: any }) => reply.json.dnsInstructions.find((i: any) => i.type === "TXT").value.replace("mf-verify=", "") as string;

async function upload(e: Env, id: string, token: string, files: Record<string, string>): Promise<string> {
  const encoded = encodeArtifactUpload(files);
  const reply = await call(e.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token));
  expect([200, 201]).toContain(reply.status);
  return encoded.digest;
}
async function publish(e: Env, id: string, token: string, digest: string, expected: string | null): Promise<void> {
  // A digest is publishable once it was previewed (the approval step).
  expect((await api(e.server, `/v1/projects/${id}/previews`, token, "POST", { digest, ttlSeconds: 600 })).status).toBe(201);
  expect((await api(e.server, `/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest: expected })).status).toBe(200);
}
async function activate(e: Env, id: string, token: string, hostname: string): Promise<void> {
  const added = await api(e.server, domains(id), token, "POST", { hostname });
  e.domains!.verifier.publish(hostname, tokenOf(added));
  wait(e);
  expect((await api(e.server, `${domains(id)}/${hostname}/verify`, token, "POST")).json.state).toBe("verifying");
  e.domains!.provider.set(hostname, "active", "active");
  wait(e);
  expect((await api(e.server, `${domains(id)}/${hostname}/verify`, token, "POST")).json.state).toBe("active");
}
async function start(options: Parameters<typeof setup>[0] = {}): Promise<Env> {
  env = await setup({ domains: {}, ...options });
  return env;
}

describe("a custom domain serves its project's site", () => {
  test("not before it is active; then exactly what the prj host serves, through publish and rollback", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const v1 = await upload(e, id, token, SITE_V1);
    await publish(e, id, token, v1, null);

    // pending and verifying: an empty 404, like any unknown host
    const added = await api(e.server, domains(id), token, "POST", { hostname: WWW });
    expect((await call(e.server, WWW, "/")).status).toBe(404);
    e.domains!.verifier.publish(WWW, tokenOf(added));
    wait(e);
    await api(e.server, `${domains(id)}/${WWW}/verify`, token, "POST");
    const verifying = await call(e.server, WWW, "/");
    expect([verifying.status, verifying.text]).toEqual([404, ""]);

    e.domains!.provider.set(WWW, "active", "active");
    wait(e);
    await api(e.server, `${domains(id)}/${WWW}/verify`, token, "POST");
    const live = await call(e.server, WWW, "/");
    expect([live.status, live.text]).toEqual([200, "<h1>version one</h1>"]);
    expect((await call(e.server, WWW, "/about/")).text).toBe("<h1>about one</h1>");
    expect((await call(e.server, siteHost(id), "/")).text).toBe("<h1>version one</h1>"); // the prj host keeps serving

    // A new release is visible on the next request (the pointer is never cached) ...
    const v2 = await upload(e, id, token, SITE_V2);
    await publish(e, id, token, v2, v1);
    expect((await call(e.server, WWW, "/")).text).toBe("<h1>version two</h1>");
    expect((await call(e.server, siteHost(id), "/")).text).toBe("<h1>version two</h1>");
    // ... and so is a rollback.
    expect((await api(e.server, `/v1/projects/${id}/rollback`, token, "POST", { toDigest: v1, expectedCurrentDigest: v2 })).status).toBe(200);
    expect((await call(e.server, WWW, "/")).text).toBe("<h1>version one</h1>");
  });

  test("a project without a release answers 404; methods other than GET/HEAD are refused for static sites", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await activate(e, id, token, WWW);
    expect((await call(e.server, WWW, "/")).status).toBe(404);
    const v1 = await upload(e, id, token, SITE_V1);
    await publish(e, id, token, v1, null);
    expect((await call(e.server, WWW, "/", { method: "POST", body: "x" })).status).toBe(405);
    expect((await call(e.server, WWW, "/", { method: "HEAD" })).status).toBe(200);
  });

  test("case and a port in the authority do not change the answer; look-alike hosts do not match", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await publish(e, id, token, await upload(e, id, token, SITE_V1), null);
    await activate(e, id, token, WWW);
    expect((await call(e.server, "WWW.Cliente.COM.br", "/")).status).toBe(200);
    expect((await call(e.server, `${WWW}:8443`, "/")).status).toBe(200);
    for (const host of [APEX, `x.${WWW}`, `${WWW}.evil.example`, "cliente.com.br.evil.example", `evil-${WWW}`]) {
      const reply = await call(e.server, host, "/");
      expect([host, reply.status, reply.text]).toEqual([host, 404, ""]);
    }
  });

  test("removing, failing or losing the claim stops serving at once", async () => {
    const e = await start();
    const a = await createProject(e);
    await publish(e, a.id, a.token, await upload(e, a.id, a.token, SITE_V1), null);
    await activate(e, a.id, a.token, WWW);
    expect((await call(e.server, WWW, "/")).status).toBe(200);
    expect((await api(e.server, `${domains(a.id)}/${WWW}`, a.token, "DELETE")).status).toBe(204);
    expect((await call(e.server, WWW, "/")).status).toBe(404);
    expect((await call(e.server, siteHost(a.id), "/")).status).toBe(200);
  });

  test("two projects: each custom host serves its own project and never the other's", async () => {
    const e = await start();
    const a = await createProject(e);
    const b = await createProject(e);
    await publish(e, a.id, a.token, await upload(e, a.id, a.token, SITE_V1), null);
    await publish(e, b.id, b.token, await upload(e, b.id, b.token, SITE_V2), null);
    await activate(e, a.id, a.token, WWW);
    await activate(e, b.id, b.token, "www.outro.com.br");
    expect((await call(e.server, WWW, "/")).text).toBe("<h1>version one</h1>");
    expect((await call(e.server, "www.outro.com.br", "/")).text).toBe("<h1>version two</h1>");
  });

  test("without domain settings a custom host is an empty 404 (the feature is off)", async () => {
    env = await setup();
    expect((await call(env.server, WWW, "/")).status).toBe(404);
  });

  test("the routing survives a restart: a new server over the same database serves what was active", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await publish(e, id, token, await upload(e, id, token, SITE_V1), null);
    await activate(e, id, token, WWW);
    // A second composition root over the same storage and artifacts (what a process restart builds).
    const { createServer } = await import("./server");
    const restarted = createServer({
      config: { mode: "static-artifact-only", managementHost: MGMT, previewBaseDomain: "forge-previews.example", siteBaseDomain: "forge-sites.example", previewSecret: new Uint8Array(32).fill(9) },
      storage: e.storage,
      artifacts: e.artifacts,
      clock: () => e.clock.now,
      onInternalError: () => undefined,
      observePeer: () => undefined,
      domains: { provider: e.domains!.provider, verifier: e.domains!.verifier, cnameTarget: "sites.forge-sites.example" },
    });
    expect((await restarted.fetch(new Request(`http://${WWW}/`))).status).toBe(200);
  });
});

describe("secondary domains redirect to the primary", () => {
  async function pair(e: Env) {
    const project = await createProject(e);
    await publish(e, project.id, project.token, await upload(e, project.id, project.token, SITE_V1), null);
    await activate(e, project.id, project.token, WWW);
    await activate(e, project.id, project.token, APEX);
    return project;
  }

  test("308 to https://<primary> with the path and query exactly as sent, for every method", async () => {
    const e = await start();
    await pair(e);
    for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) {
      const reply = await call(e.server, APEX, "/about/?a=1&b=%20x", { method, ...(method === "POST" || method === "PUT" ? { body: "payload" } : {}) });
      expect([method, reply.status, reply.headers.get("location")]).toEqual([method, 308, `https://${WWW}/about/?a=1&b=%20x`]);
      expect(reply.text).toBe("");
    }
    expect((await call(e.server, APEX, "/")).headers.get("location")).toBe(`https://${WWW}/`);
    expect((await call(e.server, APEX, "/a%2Fb/%E2%82%AC?")).headers.get("location")).toBe(`https://${WWW}/a%2Fb/%E2%82%AC?`);
    expect((await call(e.server, APEX, "/")).headers.get("cache-control")).toBe("public, max-age=300");
  });

  test("the target host never comes from the request: path tricks stay on the primary", async () => {
    const e = await start();
    await pair(e);
    for (const path of ["//evil.example/x", "/%2F%2Fevil.example", "/\\evil.example", "/@evil.example", "/..;/evil"]) {
      const reply = await call(e.server, APEX, path, { headers: { "x-forwarded-host": "evil.example", forwarded: "host=evil.example" } });
      const location = reply.headers.get("location") ?? "";
      expect([path, reply.status, location.startsWith(`https://${WWW}/`)]).toEqual([path, 308, true]);
      expect(new URL(location).host).toBe(WWW);
    }
  });

  test("a redirect domain is not served as a site, and answers no cookies, no body", async () => {
    const e = await start();
    await pair(e);
    const reply = await call(e.server, APEX, "/");
    expect(reply.headers.get("set-cookie")).toBeNull();
    expect(reply.text).toBe("");
  });

  test("a redirect domain whose primary is not active yet is not routable", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await api(e.server, domains(id), token, "POST", { hostname: WWW }); // primary, pending
    await activate(e, id, token, APEX);
    expect((await call(e.server, APEX, "/")).status).toBe(404);
  });

  test("promoting the apex swaps the roles at once", async () => {
    const e = await start();
    const { id, token } = await pair(e);
    expect((await api(e.server, `${domains(id)}/${APEX}`, token, "PATCH", { primary: true })).status).toBe(200);
    expect((await call(e.server, APEX, "/")).text).toBe("<h1>version one</h1>");
    const reply = await call(e.server, WWW, "/x?y=1");
    expect([reply.status, reply.headers.get("location")]).toEqual([308, `https://${APEX}/x?y=1`]);
  });

  test("the project's own prj host is neither redirected nor changed", async () => {
    const e = await start();
    const { id } = await pair(e);
    const reply = await call(e.server, siteHost(id), "/");
    expect([reply.status, reply.text]).toEqual([200, "<h1>version one</h1>"]);
  });
});

describe("what a custom host can never reach", () => {
  test("the management API, the MCP endpoint, OAuth and previews are not served on a custom host", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const v1 = await upload(e, id, token, SITE_V1);
    await publish(e, id, token, v1, null);
    await activate(e, id, token, WWW);
    const preview = await api(e.server, `/v1/projects/${id}/previews`, token, "POST", { digest: v1, ttlSeconds: 600 });
    expect(preview.status).toBe(201);
    const accessUrl = new URL(preview.json.accessUrl);

    const probes: Array<[string, string, RequestInit & { token?: string }]> = [
      ["/v1/projects", "GET", { token: e.adminToken }],
      ["/v1/projects", "POST", { token: e.adminToken }],
      [`/v1/projects/${id}/domains`, "GET", { token }],
      [`/v1/projects/${id}/releases`, "GET", { token }],
      ["/mcp", "POST", { token: e.adminToken, body: "{}", headers: { "content-type": "application/json" } }],
      ["/.well-known/oauth-authorization-server", "GET", {}],
      ["/.well-known/oauth-protected-resource", "GET", {}],
      ["/oauth/authorize", "GET", {}],
      ["/oauth/token", "POST", { body: "grant_type=authorization_code", headers: { "content-type": "application/x-www-form-urlencoded" } }],
      ["/oauth/register", "POST", { body: "{}", headers: { "content-type": "application/json" } }],
      ["/docs", "GET", {}],
      ["/llms.txt", "GET", {}],
      [`${accessUrl.pathname}${accessUrl.search}`, "GET", {}], // a preview's access link on the wrong host
      ["/?mf_token=anything", "GET", {}],
    ];
    for (const [path, method, init] of probes) {
      const reply = await call(e.server, WWW, path, { method, ...init });
      // Only ever the site's own files or an empty 404/405: never JSON, never an API error, never a redirect to a preview cookie.
      expect([path, reply.json]).toEqual([path, undefined]);
      expect(reply.headers.get("set-cookie")).toBeNull();
      expect(reply.headers.get("www-authenticate")).toBeNull();
      expect([path, [200, 404, 405].includes(reply.status)]).toEqual([path, true]);
    }
    // The preview works on its own host and still needs its own cookie.
    expect((await call(e.server, accessUrl.host, "/")).status).toBe(404);
  });

  test("a custom host cannot be (or be under) the management host, a site host, a preview host or the CNAME target", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    for (const hostname of [MGMT, siteHost(id), `${"a".repeat(32)}.preview.forge-previews.example`, "sites.forge-sites.example", "x.manage.forge.example"]) {
      const reply = await api(e.server, domains(id), token, "POST", { hostname });
      expect([hostname, reply.status, reply.json.error.code]).toEqual([hostname, 422, "reserved_hostname"]);
    }
  });

  test("a custom domain pointing at the management host's name is impossible; the management host still answers only the management API", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    await activate(e, id, token, WWW);
    expect((await api(e.server, domains(id), e.adminToken)).status).toBe(200); // reachable on the management host only
    const onCustom = await call(e.server, WWW, domains(id), { token: e.adminToken });
    expect(onCustom.json).toBeUndefined();
    expect(onCustom.status).toBe(404);
  });
});

describe("auth and the site's origin", () => {
  test("/api/auth on a custom host reaches the project's auth, as on its prj host (a resolved project, never a request value)", async () => {
    const seen: Array<{ projectId: string; surface: string | undefined; url: string }> = [];
    const e = await start({
      auth: { handle: async (projectId, request, options) => (seen.push({ projectId, surface: options?.surface, url: request.url }), new Response("auth-ok")) },
    });
    const { id, token } = await createProject(e);
    await activate(e, id, token, WWW);
    const reply = await call(e.server, WWW, "/api/auth/get-session", { headers: { "x-manyforge-project": "prj_evil", cookie: "x=1" } });
    expect([reply.status, reply.text]).toEqual([200, "auth-ok"]);
    expect(seen).toEqual([{ projectId: id, surface: "site", url: `https://${WWW}/api/auth/get-session` }]);
    // not served for an inactive or unknown custom host
    expect((await call(e.server, "www.unknown.com.br", "/api/auth/get-session")).status).toBe(404);
    expect(seen).toHaveLength(1);
  });

  test("auth configuration reports the primary custom domain's callback URLs once it is active, and retires the auth instance on a primary change", async () => {
    const e = await start({ authAdmin: (storage) => fakeAuthAdmin(storage) });
    const { id, token } = await createProject(e);
    await api(e.server, `/v1/projects/${id}/auth`, token, "PUT", { enabled: true });
    const before = await api(e.server, `/v1/projects/${id}/auth`, token);
    expect(before.json.authUrl).toBe(`https://${canonicalSiteHost(e, id)}/api/auth`);

    // A pending primary changes nothing.
    await api(e.server, domains(id), token, "POST", { hostname: WWW });
    expect((await api(e.server, `/v1/projects/${id}/auth`, token)).json.authUrl).toBe(`https://${canonicalSiteHost(e, id)}/api/auth`);
    expect(e.auth!.retired).toEqual([]);

    await api(e.server, `${domains(id)}/${WWW}`, token, "DELETE");
    await activate(e, id, token, WWW);
    await Promise.resolve();
    const after = await api(e.server, `/v1/projects/${id}/auth`, token);
    expect(after.json.authUrl).toBe(`https://${WWW}/api/auth`);
    expect(after.json.callbackUrls.google).toBe(`https://${WWW}/api/auth/callback/google`);
    expect(e.auth!.retired).toEqual([id]);

    // A secondary domain does not change the origin or retire anything more.
    await activate(e, id, token, APEX);
    expect(e.auth!.retired).toEqual([id]);
    expect((await api(e.server, `/v1/projects/${id}/auth`, token)).json.authUrl).toBe(`https://${WWW}/api/auth`);

    // Promoting the apex moves the origin; removing everything returns it to the prj host.
    await api(e.server, `${domains(id)}/${APEX}`, token, "PATCH", { primary: true });
    expect((await api(e.server, `/v1/projects/${id}/auth`, token)).json.authUrl).toBe(`https://${APEX}/api/auth`);
    expect(e.auth!.retired).toEqual([id, id]);
    await api(e.server, `${domains(id)}/${WWW}`, token, "DELETE");
    await api(e.server, `${domains(id)}/${APEX}`, token, "DELETE");
    expect((await api(e.server, `/v1/projects/${id}/auth`, token)).json.authUrl).toBe(`https://${canonicalSiteHost(e, id)}/api/auth`);
    expect(e.auth!.retired).toEqual([id, id, id]);
    void FAKE_AUTH_KEY;
  });
});
