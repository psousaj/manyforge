import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  OAuthClientInformationFullSchema,
  OAuthErrorResponseSchema,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { PeerInfo } from "@manyforge/gateway";
import { OAuthStore } from "@manyforge/storage";
import { createOAuthServer } from "./oauth/oauth-server";
import { api, createProject, MGMT, OPERATOR_PASSWORD, setup, testMcpConfig, type Env } from "./test-support";

const ISSUER = `https://${MGMT}`;
const RESOURCE = `${ISSUER}/mcp`;
const REDIRECT = "http://127.0.0.1:8123/cb";
const COOKIE = "__Host-mf_consent";
const MINUTE = 60_000;

let env: Env;
let mcp: Awaited<ReturnType<typeof testMcpConfig>>;

async function boot(tuning: Parameters<typeof setup>[0] = {}) {
  env = await setup({ mcp, ...tuning });
}
beforeEach(async () => {
  mcp = await testMcpConfig();
  await boot();
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

/**
 * For the volume tests (lockout levels, independent buckets, the global ceiling) that submit identical wrong passwords: each argon2 run is
 * ~100 ms and the login verifies one at a time, so 50+ of them starve the 5 s test timeout under load. This verifier runs the real
 * `Bun.password.verify` once for the repeated fixture password "wrong" against a given hash and reuses that real result for the
 * same password and hash. Any other password, the correct one included, is always verified for real. Create one per test: nothing is shared.
 */
function memoizeWrongFixture() {
  const wrongResults = new Map<string, Promise<boolean>>();
  return {
    verifyPassword: (password: string, hash: string): Promise<boolean> => {
      if (password !== "wrong") return Bun.password.verify(password, hash);
      const key = `${password}\0${hash}`;
      let result = wrongResults.get(key);
      if (result === undefined) {
        result = Bun.password.verify(password, hash);
        wrongResults.set(key, result);
      }
      return result;
    },
  };
}

const noProjects = { projectExists: () => false };
const peer = (address: string): PeerInfo => ({ requestIP: () => ({ address }) });

type Init = RequestInit & { ip?: string };
async function send(path: string, init: Init = {}) {
  const { ip, ...rest } = init;
  const response = await env.server.fetch(new Request(`http://${MGMT}${path}`, rest), ip === undefined ? undefined : peer(ip));
  const text = await response.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, headers: response.headers, text, json: parsed };
}
type Reply = Awaited<ReturnType<typeof send>>;

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const verifierOf = () => b64url(randomBytes(32));
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

async function register(over: Record<string, unknown> = {}, ip?: string): Promise<Reply> {
  return send("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Test Agent", token_endpoint_auth_method: "none", ...over }),
    ...(ip !== undefined ? { ip } : {}),
  });
}

type Registered = { clientId: string; secret: string | undefined; method: string };
async function newClient(over: Record<string, unknown> = {}): Promise<Registered> {
  const res = await register(over);
  expect(res.status).toBe(201);
  return { clientId: res.json.client_id, secret: res.json.client_secret, method: res.json.token_endpoint_auth_method };
}

type Begun = Reply & { verifier: string; challenge: string; rid: string; csrf: string; cookie: string; state: string };
async function begin(client: Registered, over: Record<string, string> = {}, ip?: string): Promise<Begun> {
  const verifier = verifierOf();
  const challenge = challengeOf(verifier);
  const state = "state-" + randomBytes(4).toString("hex");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: REDIRECT,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...over,
  });
  const res = await send(`/oauth/authorize?${params}`, ip !== undefined ? { ip } : {});
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(res.text)?.[1] ?? "";
  const cookie = /__Host-mf_consent=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
  return { ...res, verifier, challenge, rid: field("rid"), csrf: field("csrf"), cookie: cookie === "" ? "" : `${COOKIE}=${cookie}`, state };
}

const SAME_ORIGIN = { origin: ISSUER, "sec-fetch-site": "same-origin" };
/** `scope: "project:<id>"` stands for the two form fields the page really has: `scope=project` and `project_id`. */
function scopeFields(fields: Record<string, string>): Record<string, string> {
  const scope = fields.scope;
  if (scope === undefined || !scope.startsWith("project:")) return fields;
  return { ...fields, scope: "project", project_id: scope.slice("project:".length) };
}
async function submit(page: Begun, fields: Record<string, string> = {}, headers: Record<string, string> = {}, ip?: string): Promise<Reply> {
  return send("/oauth/authorize", {
    method: "POST",
    headers: { ...FORM, ...SAME_ORIGIN, ...(page.cookie !== "" ? { cookie: page.cookie } : {}), ...headers },
    body: form({ rid: page.rid, csrf: page.csrf, scope: "admin", password: OPERATOR_PASSWORD, decision: "allow", ...scopeFields(fields) }),
    ...(ip !== undefined ? { ip } : {}),
  });
}

const locationOf = (res: Reply) => new URL(res.headers.get("location") as string);

/** Registers nothing: runs consent for an existing client and returns the code. */
async function consent(client: Registered, scope = "admin", over: Record<string, string> = {}) {
  const page = await begin(client, over);
  expect(page.status).toBe(200);
  const done = await submit(page, { scope });
  expect(done.status).toBe(303);
  const location = locationOf(done);
  return { page, location, code: location.searchParams.get("code") as string, verifier: page.verifier, state: page.state };
}

function clientAuth(client: Registered): { headers: Record<string, string>; fields: Record<string, string> } {
  if (client.method === "none") return { headers: {}, fields: { client_id: client.clientId } };
  if (client.method === "client_secret_post") return { headers: {}, fields: { client_id: client.clientId, client_secret: client.secret as string } };
  const basic = Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.secret as string)}`).toString("base64");
  return { headers: { authorization: `Basic ${basic}` }, fields: {} };
}

async function tokenRequest(client: Registered, fields: Record<string, string>, headers: Record<string, string> = {}, ip?: string) {
  const auth = clientAuth(client);
  return send("/oauth/token", {
    method: "POST",
    headers: { ...FORM, ...auth.headers, ...headers },
    body: form({ ...auth.fields, ...fields }),
    ...(ip !== undefined ? { ip } : {}),
  });
}

async function codeGrant(client: Registered, flow: { code: string; verifier: string }, over: Record<string, string> = {}) {
  return tokenRequest(client, {
    grant_type: "authorization_code",
    code: flow.code,
    redirect_uri: REDIRECT,
    code_verifier: flow.verifier,
    resource: RESOURCE,
    ...over,
  });
}

/** A client that already went through consent once, so errors may be sent to its redirect URI. */
async function approvedClient(over: Record<string, unknown> = {}): Promise<Registered> {
  const client = await newClient(over);
  await consent(client);
  return client;
}

async function session(over: Record<string, unknown> = {}, scope = "admin") {
  const client = await newClient(over);
  const flow = await consent(client, scope);
  const tokens = await codeGrant(client, flow);
  expect(tokens.status).toBe(200);
  return { client, flow, tokens: tokens.json as { access_token: string; refresh_token: string; expires_in: number } };
}

describe("when neither MANYFORGE_OPERATOR_PASSWORD nor MANYFORGE_OPERATOR_PASSWORD_HASH is configured", () => {
  test("every OAuth, well-known and /mcp path is a 404 like any unknown path", async () => {
    await env.cleanup();
    env = await setup({}); // no `mcp`
    for (const [method, path] of [
      ["GET", "/.well-known/oauth-protected-resource"],
      ["GET", "/.well-known/oauth-protected-resource/mcp"],
      ["GET", "/.well-known/oauth-authorization-server"],
      ["POST", "/oauth/register"],
      ["GET", "/oauth/authorize"],
      ["POST", "/oauth/authorize"],
      ["POST", "/oauth/token"],
      ["POST", "/oauth/revoke"],
      ["GET", "/oauth/ui.css"],
      ["GET", "/mcp"],
      ["POST", "/mcp"],
    ] as const) {
      const res = await send(path, { method });
      expect([path, res.status]).toEqual([path, 404]);
    }
  });
});

describe("discovery", () => {
  test("protected resource metadata validates against the MCP SDK schema, at both paths", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await send(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const metadata = OAuthProtectedResourceMetadataSchema.parse(res.json);
      expect(metadata.resource).toBe(RESOURCE);
      expect(metadata.authorization_servers).toEqual([ISSUER]);
    }
  });

  test("authorization server metadata validates and advertises S256 only and the iss parameter", async () => {
    const res = await send("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const metadata = OAuthMetadataSchema.parse(res.json);
    expect(metadata.issuer).toBe(ISSUER);
    expect(metadata.authorization_endpoint).toBe(`${ISSUER}/oauth/authorize`);
    expect(metadata.token_endpoint).toBe(`${ISSUER}/oauth/token`);
    expect(metadata.registration_endpoint).toBe(`${ISSUER}/oauth/register`);
    expect(metadata.revocation_endpoint).toBe(`${ISSUER}/oauth/revoke`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.response_types_supported).toEqual(["code"]);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(res.json.authorization_response_iss_parameter_supported).toBe(true);
  });

  test("spoofed Host and X-Forwarded-* headers change nothing: URLs come from configuration", async () => {
    const spoof = { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", forwarded: "host=evil.example;proto=http" };
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]) {
      const res = await send(path, { headers: spoof });
      expect(res.status).toBe(200);
      expect(res.text).not.toContain("evil");
      expect(res.text).toContain(MGMT);
    }
    // a redirect's iss is the configured issuer too
    const client = await newClient();
    const done = await consent(client, "admin", {});
    expect(done.location.searchParams.get("iss")).toBe(ISSUER);
    // and a request that really addresses another host is not served by the authorization server at all
    const other = await env.server.fetch(new Request("http://evil.example/.well-known/oauth-authorization-server"));
    expect(other.status).toBe(404);
  });
});

describe("dynamic client registration", () => {
  test("registers a public client and the response validates against the SDK schema", async () => {
    const res = await register({ grant_types: ["authorization_code", "refresh_token"] });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const info = OAuthClientInformationFullSchema.parse(res.json);
    expect(info.client_id).toMatch(/^mfc_[A-Za-z0-9_-]{22}$/);
    expect(info.client_secret).toBeUndefined();
    expect(info.redirect_uris).toEqual([REDIRECT]);
    expect(res.json.token_endpoint_auth_method).toBe("none");
    expect(res.json.grant_types).toEqual(["authorization_code", "refresh_token"]);
  });

  test("confidential methods get a secret once, stored only as a hash; the RFC default is client_secret_basic", async () => {
    const post = await register({ token_endpoint_auth_method: "client_secret_post" });
    expect(post.json.client_secret).toMatch(/^mfcs_[A-Za-z0-9_-]{43}$/);
    expect(post.json.client_secret_expires_at).toBe(0);
    const dflt = await register({ token_endpoint_auth_method: undefined });
    expect(dflt.json.token_endpoint_auth_method).toBe("client_secret_basic");
    expect(dflt.json.client_secret).toBeDefined();
    expect(JSON.stringify(env.storage.sqlite.query("SELECT * FROM oauth_clients").all())).not.toContain(post.json.client_secret);
  });

  test.each([
    ["javascript: scheme", { redirect_uris: ["javascript:alert(1)"] }],
    ["data: scheme", { redirect_uris: ["data:text/html,hi"] }],
    ["custom scheme", { redirect_uris: ["cursor://app/callback"] }],
    ["plain http on a public host", { redirect_uris: ["http://evil.example/cb"] }],
    ["fragment", { redirect_uris: ["https://client.example/cb#x"] }],
    ["credentials", { redirect_uris: ["https://user:pw@client.example/cb"] }],
    ["whitespace", { redirect_uris: ["https://client.example/a b"] }],
    ["backslash", { redirect_uris: ["https://client.example\\@evil.example/"] }],
    ["not a URL", { redirect_uris: ["nope"] }],
    ["no redirect URIs", { redirect_uris: [] }],
    ["six redirect URIs", { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://client.example/${i}`) }],
    ["a URI over 2048 characters", { redirect_uris: [`https://client.example/${"a".repeat(2050)}`] }],
    ["redirect_uris of the wrong type", { redirect_uris: "https://client.example/cb" }],
  ])("rejects %s with invalid_redirect_uri and registers nothing", async (_name, over) => {
    const res = await register(over);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_redirect_uri");
    expect(env.server.oauth.countUnapproved()).toBe(0);
  });

  test.each([
    ["response_types token", { response_types: ["token"] }],
    ["implicit grant", { grant_types: ["implicit"] }],
    ["client_credentials", { grant_types: ["client_credentials"] }],
    ["no authorization_code", { grant_types: ["refresh_token"] }],
    ["unsupported auth method", { token_endpoint_auth_method: "private_key_jwt" }],
    ["empty name", { client_name: "" }],
    ["name over 100", { client_name: "x".repeat(101) }],
    ["name with control characters", { client_name: "a\u0000b" }],
    ["name with a bidi override", { client_name: "a‮b" }],
    ["name of the wrong type", { client_name: 5 }],
  ])("rejects %s with invalid_client_metadata", async (_name, over) => {
    const res = await register(over);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_client_metadata");
    expect(env.server.oauth.countUnapproved()).toBe(0);
  });

  test("accepts https and loopback redirect URIs (IPv4, IPv6, localhost) and de-duplicates", async () => {
    const res = await register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://[::1]:9/cb", "http://localhost:3000/cb", REDIRECT, REDIRECT] });
    expect(res.status).toBe(201);
    expect(res.json.redirect_uris).toHaveLength(4);
  });

  test("refuses a wrong content type, malformed JSON and an oversized body", async () => {
    const wrongType = await send("/oauth/register", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect(wrongType.status).toBe(415);
    const bad = await send("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(bad.status).toBe(400);
    const array = await send("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: "[]" });
    expect(array.status).toBe(400);
    const big = JSON.stringify({ redirect_uris: [REDIRECT], client_name: "x".repeat(9000) });
    const declared = await send("/oauth/register", { method: "POST", headers: { "content-type": "application/json", "content-length": String(big.length) }, body: big });
    expect(declared.status).toBe(413);
    // no Content-Length at all: the bounded reader enforces the limit itself
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const streamed = await send("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as Init);
    expect(streamed.status).toBe(413);
    expect(env.server.oauth.countUnapproved()).toBe(0);
  });

  test("rate limits per address (429 with Retry-After), globally, and keys on the trusted proxy's forwarded address only", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { registerPerIpPerHour: 2, registerGlobalPerHour: 5 } }, trustedProxies: ["10.0.0.1"] });
    expect((await register({}, "203.0.113.1")).status).toBe(201);
    expect((await register({}, "203.0.113.1")).status).toBe(201);
    const limited = await register({}, "203.0.113.1");
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe("temporarily_unavailable");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // another address has its own bucket
    expect((await register({}, "203.0.113.2")).status).toBe(201);
    // an untrusted peer cannot choose its bucket with X-Forwarded-For
    const spoof = await send("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.9" },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      ip: "203.0.113.1",
    });
    expect(spoof.status).toBe(429);
    // behind the trusted proxy the forwarded client address is the key
    const viaProxy = (forwarded: string) =>
      send("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": forwarded },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
        ip: "10.0.0.1",
      });
    expect((await viaProxy("198.51.100.50")).status).toBe(201);
    // 4 registered so far; the global budget of 5 is spent on the next one, then refused for everybody
    expect((await viaProxy("198.51.100.51")).status).toBe(201);
    expect((await viaProxy("198.51.100.52")).status).toBe(429);
    env.clock.now += 61 * MINUTE;
    expect((await viaProxy("198.51.100.53")).status).toBe(201);
  });

  test("caps unapproved and approved clients", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { maxUnapprovedClients: 2, maxApprovedClients: 1 } } });
    const first = await newClient();
    await newClient();
    const capped = await register();
    expect(capped.status).toBe(429);
    expect(capped.json.error).toBe("temporarily_unavailable");
    expect(capped.headers.get("retry-after")).toBe("3600");
    // approving one frees an unapproved slot but fills the approved cap
    await consent(first);
    expect(env.server.oauth.countApproved()).toBe(1);
    expect((await register()).status).toBe(429);
  });

  test("unapproved clients are pruned after 24 hours, approved ones never", async () => {
    const stale = await newClient();
    const kept = await newClient();
    await consent(kept);
    env.clock.now += 24 * 60 * MINUTE + 1;
    expect((await register()).status).toBe(201); // maintenance runs on this request
    expect(env.server.oauth.getClient(stale.clientId)).toBeUndefined();
    expect(env.server.oauth.getClient(kept.clientId)).toBeDefined();
  });
});

describe("authorization endpoint: errors that must never redirect", () => {
  async function expectPage(path: string) {
    const res = await send(path);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(res.text).not.toContain("<form");
    return res;
  }
  const base = (client: Registered, over: Record<string, string>) =>
    `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT,
      state: "s",
      code_challenge: challengeOf("x".repeat(43)),
      code_challenge_method: "S256",
      resource: RESOURCE,
      ...over,
    })}`;

  test("unknown, malformed, missing and repeated client_id render a page", async () => {
    const client = await newClient();
    await expectPage(base({ ...client, clientId: "mfc_" + "A".repeat(22) }, {}));
    await expectPage(base({ ...client, clientId: "garbage" }, {}));
    await expectPage(`/oauth/authorize?response_type=code&redirect_uri=${encodeURIComponent(REDIRECT)}`);
    await expectPage(`${base(client, {})}&client_id=${client.clientId}`);
  });

  test("a revoked client renders a page", async () => {
    const client = await newClient();
    env.server.oauth.revokeClient(client.clientId);
    await expectPage(base(client, {}));
  });

  test.each([
    ["a different redirect_uri", REDIRECT.replace("8123", "8124")],
    ["a different path", "http://127.0.0.1:8123/other"],
    ["a different host", "http://localhost:8123/cb"],
    ["a trailing slash", REDIRECT + "/"],
    ["an extra query", REDIRECT + "?x=1"],
    ["an attacker URL", "https://evil.example/cb"],
    ["empty", ""],
  ])("redirect_uri with %s renders a page (loopback matching includes the port)", async (_name, uri) => {
    const client = await newClient();
    await expectPage(base(client, { redirect_uri: uri }));
  });

  test("a missing or repeated redirect_uri renders a page", async () => {
    const client = await newClient();
    const noUri = new URLSearchParams(base(client, {}).split("?")[1]);
    noUri.delete("redirect_uri");
    await expectPage(`/oauth/authorize?${noUri}`);
    await expectPage(`${base(client, {})}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}`);
  });
});

describe("authorization endpoint: errors for an approved client redirect with state and iss", () => {
  async function failure(client: Registered, over: Record<string, string>) {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT,
      state: "xyz",
      code_challenge: challengeOf("v".repeat(43)),
      code_challenge_method: "S256",
      resource: RESOURCE,
      ...over,
    });
    for (const [key, value] of Object.entries(over)) if (value === "") params.delete(key);
    const res = await send(`/oauth/authorize?${params}`);
    expect(res.status).toBe(303);
    const location = locationOf(res);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("iss")).toBe(ISSUER);
    return location.searchParams;
  }

  test("the plain PKCE method is refused", async () => {
    const client = await approvedClient();
    const result = await failure(client, { code_challenge_method: "plain" });
    expect(result.get("error")).toBe("invalid_request");
    expect(result.get("state")).toBe("xyz");
  });

  test("a missing method (which would default to plain) and a missing or malformed challenge are refused", async () => {
    const client = await approvedClient();
    expect((await failure(client, { code_challenge_method: "" })).get("error")).toBe("invalid_request");
    expect((await failure(client, { code_challenge: "" })).get("error")).toBe("invalid_request");
    expect((await failure(client, { code_challenge: "short" })).get("error")).toBe("invalid_request");
  });

  test("response_type other than code, and a wrong or repeated resource", async () => {
    const client = await approvedClient();
    expect((await failure(client, { response_type: "token" })).get("error")).toBe("unsupported_response_type");
    expect((await failure(client, { resource: "https://other.example/mcp" })).get("error")).toBe("invalid_target");
    expect((await failure(client, { resource: `${RESOURCE}/` })).get("error")).toBe("invalid_target");
    expect((await failure(client, { resource: RESOURCE.toUpperCase() })).get("error")).toBe("invalid_target");
    expect((await failure(client, { resource: `${RESOURCE}?x=1` })).get("error")).toBe("invalid_target");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT,
      code_challenge: challengeOf("v".repeat(43)),
      code_challenge_method: "S256",
    });
    params.append("resource", RESOURCE);
    params.append("resource", RESOURCE);
    const twice = await send(`/oauth/authorize?${params}`);
    expect(locationOf(twice).searchParams.get("error")).toBe("invalid_target");
  });

  test("an oversized state is refused without echoing it", async () => {
    const client = await approvedClient();
    const res = await send(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.clientId,
        redirect_uri: REDIRECT,
        state: "s".repeat(600),
        code_challenge: challengeOf("v".repeat(43)),
        code_challenge_method: "S256",
        resource: RESOURCE,
      })}`,
    );
    const location = locationOf(res);
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.has("state")).toBe(false);
  });
});

describe("authorize: the resource parameter is optional", () => {
  test("absent: the consent page is shown, and the grant is bound to the server's resource", async () => {
    const client = await newClient();
    const verifier = verifierOf();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT,
      state: "s1",
      code_challenge: challengeOf(verifier),
      code_challenge_method: "S256",
    });
    const res = await send(`/oauth/authorize?${params}`);
    expect(res.status).toBe(200);
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(res.text)?.[1] ?? "";
    const cookie = /__Host-mf_consent=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const page = { ...res, verifier, challenge: challengeOf(verifier), rid: field("rid"), csrf: field("csrf"), cookie: `${COOKIE}=${cookie}`, state: "s1" } as Begun;
    const done = await submit(page);
    expect(done.status).toBe(303);
    const flow = { code: locationOf(done).searchParams.get("code") as string, verifier };
    const tokens = await tokenRequest(client, { grant_type: "authorization_code", code: flow.code, redirect_uri: REDIRECT, code_verifier: verifier }); // the token request may omit it too
    expect(tokens.status).toBe(200);
    expect(env.storage.sqlite.query("SELECT resource FROM oauth_grants").get()).toEqual({ resource: RESOURCE });
    expect(env.server.oauth.authenticateAccess(tokens.json.access_token, RESOURCE)).toBeDefined();
    expect(env.server.oauth.authenticateAccess(tokens.json.access_token, "https://other.example/mcp")).toBeUndefined();
  });

  test("present and exact: still accepted; present and different, or repeated: invalid_target", async () => {
    const client = await approvedClient();
    expect((await begin(client)).status).toBe(200);
    const other = await begin(client, { resource: "https://other.example/mcp" });
    expect(other.status).toBe(303);
    expect(locationOf(other).searchParams.get("error")).toBe("invalid_target");
    expect(locationOf(other).searchParams.get("iss")).toBe(ISSUER);
    const empty = await begin(client, { resource: "" }); // present but empty is not the resource
    expect(locationOf(empty).searchParams.get("error")).toBe("invalid_target");
  });
});

describe("consent page", () => {
  test("is served with strict headers, the exact redirect origin in form-action, and no inline script or style", async () => {
    const client = await newClient();
    const page = await begin(client);
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy") as string;
    expect(csp).toContain(`form-action 'self' http://127.0.0.1:8123`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toMatch(/script-src[^;]*'/); // no script source at all: default-src 'none' covers it
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.text).not.toMatch(/<script/i);
    expect(page.text).not.toMatch(/\sstyle=/i);
    expect(page.text).not.toMatch(/\son[a-z]+=/i);
    expect(page.text).toContain('href="/oauth/ui.css"');
    expect(page.text).toContain('name="password" type="password"');
  });

  test("the pending-request cookie is __Host- prefixed, Secure, HttpOnly, SameSite=Strict, Path=/ and carries no Domain", async () => {
    const page = await begin(await newClient());
    const cookie = page.headers.get("set-cookie") as string;
    expect(cookie).toMatch(/^__Host-mf_consent=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+;/);
    for (const part of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"]) expect(cookie).toContain(part);
    expect(cookie).not.toMatch(/Domain=/i);
    expect(cookie).toContain(`${page.rid}.${page.csrf}`);
  });

  test("escapes the client name; the access choice is a picker plus a project id field, never a list of projects", async () => {
    const client = await newClient({ client_name: `<img src=x onerror=alert(1)> & "co"` });
    const created = await createProject(env);
    const page = await begin(client);
    expect(page.text).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;co&quot;");
    expect(page.text).not.toContain("<img src=x");
    expect(page.text).not.toContain(created.id); // nothing about projects is shown before the password
    expect(page.text).not.toContain("value=\"project:");
    expect(page.text).toContain('value="admin"');
    expect(page.text).toContain('<option value="project">');
    expect(page.text).toMatch(/<input id="project_id" name="project_id" type="text"[^>]*maxlength="64"/);
    expect(page.text).toContain("never been approved"); // first approval warning
    expect(page.text).toContain("127.0.0.1:8123");
  });

  test("serves the one static stylesheet and nothing else needs script", async () => {
    const res = await send("/oauth/ui.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.text).toContain("main{");
  });

  test("the error page carries the same security headers", async () => {
    const res = await send("/oauth/authorize?client_id=nope");
    for (const name of ["content-security-policy", "x-frame-options", "referrer-policy", "cross-origin-opener-policy", "x-content-type-options"]) {
      expect(res.headers.get(name)).not.toBeNull();
    }
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("consent submission", () => {
  test("a correct password redirects with code, state and iss only, and records the consent", async () => {
    const client = await newClient();
    const flow = await consent(client);
    expect([...flow.location.searchParams.keys()].sort()).toEqual(["code", "iss", "state"]);
    expect(`${flow.location.origin}${flow.location.pathname}`).toBe(REDIRECT);
    expect(flow.location.searchParams.get("state")).toBe(flow.state);
    expect(flow.location.searchParams.get("iss")).toBe(ISSUER);
    expect(flow.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env.server.oauth.getClient(client.clientId)?.approvedAt).toBe(env.clock.now);
    const events = env.storage.sqlite.query("SELECT event FROM oauth_audit ORDER BY id").all() as { event: string }[];
    expect(events.map((e) => e.event)).toEqual(["client_registered", "consent_granted"]);
  });

  test("clears the pending cookie on completion, and the pending request cannot be reused", async () => {
    const client = await newClient();
    const page = await begin(client);
    const done = await submit(page);
    expect(done.headers.get("set-cookie")).toMatch(/__Host-mf_consent=;.*Max-Age=0/);
    const again = await submit(page);
    expect(again.status).toBe(403);
    expect(again.headers.get("location")).toBeNull();
  });

  test("a project-narrowed grant is created for the chosen project; an unknown project is refused only after the password", async () => {
    const client = await newClient();
    const created = await createProject(env);
    const flow = await consent(client, `project:${created.id}`);
    const tokens = await codeGrant(client, flow);
    expect(tokens.status).toBe(200);
    expect(env.server.oauth.authenticateAccess(tokens.json.access_token, RESOURCE)?.scope).toEqual({ kind: "project", projectId: created.id });

    const page = await begin(client);
    const missing = await submit(page, { scope: "project:prj_does-not-exist" });
    expect(missing.status).toBe(400);
    expect(missing.text).toContain("No project has that id");
    // a malformed id, or no choice at all, is refused before the password is looked at
    for (const bad of ["", "root", "project:", "project:../x", "admin "]) {
      const refused = await submit(page, { scope: bad });
      expect(refused.status).toBe(400);
      expect(refused.headers.get("location")).toBeNull();
    }
    // a correct password with an unknown project is not a failed login, and burned no attempt
    expect(env.storage.sqlite.query("SELECT count(*) AS n FROM oauth_audit WHERE event = 'login_failed'").get()).toEqual({ n: 0 });
    expect((await submit(page)).status).toBe(303);
  });

  test("deny: an approved client gets access_denied with state and iss (audited)", async () => {
    const client = await approvedClient();
    const page = await begin(client);
    const res = await submit(page, { decision: "deny", password: "" });
    expect(res.status).toBe(303);
    const location = locationOf(res);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe(page.state);
    expect(location.searchParams.get("iss")).toBe(ISSUER);
    expect(location.searchParams.has("code")).toBe(false);
    const events = env.storage.sqlite.query("SELECT event FROM oauth_audit ORDER BY id").all() as { event: string }[];
    expect(events.at(-1)?.event).toBe("consent_denied");
  });

  test("a wrong password re-renders the form (no redirect, nothing granted)", async () => {
    const client = await newClient();
    const page = await begin(client);
    const res = await submit(page, { password: "nope" });
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    expect(res.text).toContain("Incorrect password. 2 attempts left");
    expect(env.server.oauth.getClient(client.clientId)?.approvedAt).toBeNull();
    // the same page still works with the right one
    expect((await submit(page)).status).toBe(303);
  });

  test("at most 3 attempts per pending request, then it is dead even with the right password", async () => {
    const client = await newClient();
    const page = await begin(client);
    expect((await submit(page, { password: "a" })).status).toBe(403);
    expect((await submit(page, { password: "b" })).status).toBe(403);
    const third = await submit(page, { password: "c" });
    expect(third.status).toBe(403);
    expect(third.text).toContain("Too many incorrect attempts");
    const fourth = await submit(page);
    expect(fourth.status).toBe(403);
    expect(fourth.headers.get("location")).toBeNull();
    expect(env.server.oauth.getClient(client.clientId)?.approvedAt).toBeNull();
  });

  test("an expired pending request is refused", async () => {
    const client = await newClient();
    const page = await begin(client);
    env.clock.now += 11 * MINUTE;
    const res = await submit(page);
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  test("a password over the length bound is refused without being hashed", async () => {
    let verified = 0;
    await env.cleanup();
    await boot({
      oauthTuning: {
        verifyPassword: async () => {
          verified += 1;
          return true;
        },
      },
    });
    const page = await begin(await newClient());
    const res = await submit(page, { password: "x".repeat(300) });
    expect(res.status).toBe(400);
    expect(verified).toBe(0);
  });

  test("password verification runs one at a time", async () => {
    let running = 0;
    let peak = 0;
    await env.cleanup();
    await boot({
      oauthTuning: {
        verifyPassword: async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 15));
          running -= 1;
          return false;
        },
      },
    });
    const client = await newClient();
    const pages = await Promise.all([begin(client), begin(client), begin(client)]);
    await Promise.all(pages.map((page) => submit(page, { password: "wrong" })));
    expect(peak).toBe(1);
  });
});

describe("CSRF and origin checks", () => {
  test("a POST without the cookie, with a mismatched cookie or csrf, or an unknown request id is refused and leaves the request usable", async () => {
    const client = await newClient();
    const page = await begin(client);
    const refused = async (res: Reply) => {
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    };
    await refused(await submit({ ...page, cookie: "" }));
    await refused(await submit({ ...page, cookie: `${COOKIE}=${page.rid}.${"A".repeat(page.csrf.length)}` }));
    await refused(await submit(page, { csrf: "A".repeat(page.csrf.length) }));
    await refused(await submit({ ...page, rid: "A".repeat(page.rid.length), cookie: `${COOKIE}=${"A".repeat(page.rid.length)}.${page.csrf}` }));
    await refused(await submit({ ...page, cookie: `${page.cookie}; ${page.cookie}` })); // duplicate cookie
    await refused(await submit({ ...page, cookie: `evil=1; other=${page.rid}.${page.csrf}` })); // right value, wrong cookie name
    expect(env.server.oauth.getClient(client.clientId)?.approvedAt).toBeNull();
    expect((await submit(page)).status).toBe(303);
  });

  test("a cross-origin POST is refused: wrong Origin, missing Origin without Fetch Metadata, cross-site Sec-Fetch-Site", async () => {
    const client = await newClient();
    const page = await begin(client);
    for (const headers of [
      { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
      { origin: "https://evil.example" },
      { origin: `http://${MGMT}` }, // not the issuer: scheme differs
      { origin: ISSUER, "sec-fetch-site": "cross-site" },
      { origin: ISSUER, "sec-fetch-site": "same-site" },
      { origin: "null", "sec-fetch-site": "cross-site" },
    ]) {
      const res = await send("/oauth/authorize", {
        method: "POST",
        headers: { ...FORM, cookie: page.cookie, ...headers },
        body: form({ rid: page.rid, csrf: page.csrf, scope: "admin", password: OPERATOR_PASSWORD, decision: "allow" }),
      });
      expect([JSON.stringify(headers), res.status]).toEqual([JSON.stringify(headers), 403]);
      expect(res.headers.get("location")).toBeNull();
    }
    // no Origin and no Sec-Fetch-Site at all
    const bare = await send("/oauth/authorize", {
      method: "POST",
      headers: { ...FORM, cookie: page.cookie },
      body: form({ rid: page.rid, csrf: page.csrf, scope: "admin", password: OPERATOR_PASSWORD, decision: "allow" }),
    });
    expect(bare.status).toBe(403);
  });

  test("accepts what a no-referrer page really sends: Origin null with Sec-Fetch-Site same-origin, or no Origin with it", async () => {
    const client = await newClient();
    const a = await begin(client);
    expect((await submit(a, {}, { origin: "null" })).status).toBe(303);
    const b = await begin(client);
    const res = await send("/oauth/authorize", {
      method: "POST",
      headers: { ...FORM, cookie: b.cookie, "sec-fetch-site": "same-origin" },
      body: form({ rid: b.rid, csrf: b.csrf, scope: "admin", password: OPERATOR_PASSWORD, decision: "allow" }),
    });
    expect(res.status).toBe(303);
  });

  test("rejects a wrong content type, a repeated field and an oversized body", async () => {
    const page = await begin(await newClient());
    const send_ = (headers: Record<string, string>, body: string) =>
      send("/oauth/authorize", { method: "POST", headers: { ...SAME_ORIGIN, cookie: page.cookie, ...headers }, body });
    expect((await send_({ "content-type": "application/json" }, "{}")).status).toBe(415);
    expect((await send_(FORM, `rid=${page.rid}&rid=${page.rid}&csrf=${page.csrf}&decision=allow`)).status).toBe(400);
    expect((await send_({ ...FORM, "content-length": "9000" }, "x".repeat(9000))).status).toBe(413);
  });
});

describe("lockout", () => {
  async function fail(client: Registered, times: number, ip?: string): Promise<Reply> {
    let last: Reply | undefined;
    let page = await begin(client, {}, ip);
    let attempts = 0;
    for (let i = 0; i < times; i++) {
      if (attempts === 3) {
        page = await begin(client, {}, ip);
        attempts = 0;
      }
      last = await submit(page, { password: "wrong" }, {}, ip);
      attempts += 1;
    }
    return last as Reply;
  }

  test("5 wrong passwords in 15 minutes lock the login for 15 minutes, doubling each time up to 24 hours", async () => {
    await env.cleanup();
    await boot({ oauthTuning: memoizeWrongFixture() });
    const client = await newClient();
    await consent(client); // an approved client: an unapproved one would be pruned after 24 hours of simulated time
    const locked = await fail(client, 5);
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("900");
    expect(locked.headers.get("location")).toBeNull();

    // while locked even the right password is refused, new requests are refused, and nothing is granted
    const during = await begin(client);
    expect(during.status).toBe(429);
    expect(during.headers.get("retry-after")).toBe("900");
    env.clock.now += 14 * MINUTE;
    expect((await begin(client)).status).toBe(429);

    // each further lockout is twice as long, up to 24 hours
    const waits = [1800, 3600, 7200, 14400, 28800, 57600, 86400, 86400];
    env.clock.now += 15 * MINUTE + 1000;
    for (const wait of waits) {
      const again = await fail(client, 5);
      expect([wait, again.status, again.headers.get("retry-after")]).toEqual([wait, 429, String(wait)]);
      env.clock.now += wait * 1000 + 1000;
    }

    // after the lock ends the right password works and resets the level
    const flow = await consent(client);
    expect(flow.code).toBeDefined();
    const reset = await fail(client, 5);
    expect(reset.headers.get("retry-after")).toBe("900");

    const events = env.storage.sqlite.query("SELECT event FROM oauth_audit").all() as { event: string }[];
    expect(events.filter((e) => e.event === "lockout")).toHaveLength(10);
    expect(events.filter((e) => e.event === "login_failed")).toHaveLength(50);
  });

  test("failures older than 15 minutes do not add up", async () => {
    const client = await newClient();
    await fail(client, 4);
    env.clock.now += 16 * MINUTE;
    const res = await fail(client, 4);
    expect(res.status).toBe(403); // not locked
    expect((await begin(client)).status).toBe(200);
  });

  test("a restart does not hand a guesser a fresh budget: the lock is rebuilt from the audit log", async () => {
    const client = await newClient();
    await fail(client, 5);
    const restarted = createOAuthServer({
      issuer: ISSUER,
      resource: RESOURCE,
      store: new OAuthStore(env.storage.db, { clock: () => env.clock.now }),
      projects: noProjects,
      operatorPasswordHash: "unused",
      trustedProxies: new Set(),
      now: () => env.clock.now,
      onInternalError: () => undefined,
    });
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT,
      code_challenge: challengeOf("v".repeat(43)),
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    const res = await restarted.handle(new Request(`http://${MGMT}/oauth/authorize?${params}`));
    expect(res?.status).toBe(429);
  });

  test("per-address buckets limit password POSTs and key on the proxy-forwarded address only when the peer is trusted", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { authorizePostPerIpPer15Min: 2 } }, trustedProxies: ["10.0.0.1"] });
    const client = await newClient();
    const page = await begin(client);
    const attempt = (ip: string, headers: Record<string, string> = {}) => submit(page, { password: "wrong" }, headers, ip);
    expect((await attempt("203.0.113.7")).status).toBe(403);
    expect((await attempt("203.0.113.7", { "x-forwarded-for": "198.51.100.1" })).status).toBe(403);
    // an untrusted peer cannot escape its bucket by rotating X-Forwarded-For
    const limited = await attempt("203.0.113.7", { "x-forwarded-for": "198.51.100.2" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // another address, and clients forwarded by the trusted proxy, have their own buckets
    expect((await attempt("203.0.113.8")).status).not.toBe(429);
    expect((await attempt("10.0.0.1", { "x-forwarded-for": "198.51.100.3" })).status).not.toBe(429);
    expect((await attempt("10.0.0.1", { "x-forwarded-for": "198.51.100.4" })).status).not.toBe(429);
    // ... and one forwarded client is limited on its own
    expect((await attempt("10.0.0.1", { "x-forwarded-for": "198.51.100.3" })).status).not.toBe(429);
    expect((await attempt("10.0.0.1", { "x-forwarded-for": "198.51.100.3" })).status).toBe(429);
  });
});

describe("token endpoint: authorization_code", () => {
  test("exchanges a code for a Bearer token pair with no-store headers; the response validates against the SDK schema", async () => {
    const { tokens } = await session();
    expect(OAuthTokensSchema.parse(tokens).token_type).toBe("Bearer");
    expect(tokens.access_token).toMatch(/^mfat_[A-Za-z0-9_-]{43}$/);
    expect(tokens.refresh_token).toMatch(/^mfrt_[A-Za-z0-9_-]{43}$/);
    expect(tokens.expires_in).toBe(3600);
    const client = await newClient();
    const flow = await consent(client);
    const res = await codeGrant(client, flow);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("the plain PKCE method is not a way around S256: a plain verifier equal to the challenge is refused", async () => {
    const client = await newClient();
    const flow = await consent(client);
    // an attacker who knows only the challenge presents it as the verifier
    const res = await codeGrant(client, { code: flow.code, verifier: challengeOf(flow.verifier) });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_grant");
  });

  test("a wrong verifier fails with invalid_grant and burns the code (nothing was issued, so nothing is revoked)", async () => {
    const client = await newClient();
    const flow = await consent(client);
    const wrong = await codeGrant(client, { code: flow.code, verifier: verifierOf() });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe("invalid_grant");
    const right = await codeGrant(client, flow);
    expect(right.status).toBe(400);
    expect(right.json.error).toBe("invalid_grant");
    expect(env.storage.sqlite.query("SELECT revoked_at FROM oauth_grants").get()).toEqual({ revoked_at: null });
  });

  test("replaying a used code fails and revokes the grant and the tokens it produced", async () => {
    const client = await newClient();
    const flow = await consent(client);
    const first = await codeGrant(client, flow);
    expect(first.status).toBe(200);
    expect(env.server.oauth.authenticateAccess(first.json.access_token, RESOURCE)).toBeDefined();
    const replay = await codeGrant(client, flow);
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe("invalid_grant");
    expect(env.server.oauth.authenticateAccess(first.json.access_token, RESOURCE)).toBeUndefined();
    const refreshed = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: first.json.refresh_token });
    expect(refreshed.json.error).toBe("invalid_grant");
    const row = env.storage.sqlite.query("SELECT revoke_reason FROM oauth_grants").get() as { revoke_reason: string };
    expect(row.revoke_reason).toBe("code_reuse");
    const events = (env.storage.sqlite.query("SELECT event FROM oauth_audit").all() as { event: string }[]).map((e) => e.event);
    expect(events).toContain("code_reuse");
    expect(events).toContain("grant_revoked");
  });

  test("a code expires after 60 seconds", async () => {
    const client = await newClient();
    const flow = await consent(client);
    env.clock.now += 61_000;
    const res = await codeGrant(client, flow);
    expect(res.json.error).toBe("invalid_grant");
    // an expired unused code is not evidence of theft
    expect(env.storage.sqlite.query("SELECT revoked_at FROM oauth_grants").get()).toEqual({ revoked_at: null });
  });

  test("a wrong redirect_uri is invalid_grant; a missing parameter is invalid_request", async () => {
    const client = await newClient();
    const flow = await consent(client);
    expect((await codeGrant(client, flow, { redirect_uri: REDIRECT + "/x" })).json.error).toBe("invalid_grant");
    const flow2 = await consent(client);
    for (const missing of ["code", "redirect_uri", "code_verifier"]) {
      const res = await codeGrant(client, flow2, { [missing]: "" });
      expect([missing, res.json.error]).toEqual([missing, "invalid_request"]);
    }
    expect((await codeGrant(client, flow2, { code_verifier: "short" })).json.error).toBe("invalid_request");
  });

  test("a wrong resource is invalid_target and does not consume the code", async () => {
    const client = await newClient();
    const flow = await consent(client);
    const res = await codeGrant(client, flow, { resource: "https://other.example/mcp" });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_target");
    expect((await codeGrant(client, flow)).status).toBe(200);
    // resource may be omitted at the token endpoint: the grant is already bound
    const flow3 = await consent(client);
    const omitted = await tokenRequest(client, { grant_type: "authorization_code", code: flow3.code, redirect_uri: REDIRECT, code_verifier: flow3.verifier });
    expect(omitted.status).toBe(200);
  });

  test("a code issued to another client is invalid_grant", async () => {
    const a = await newClient();
    const b = await newClient();
    await consent(b); // approve b so it can authenticate
    const flow = await consent(a);
    const res = await codeGrant(b, flow);
    expect(res.json.error).toBe("invalid_grant");
    expect((await codeGrant(a, flow)).status).toBe(200);
  });

  test("an unknown grant_type is unsupported_grant_type; a repeated parameter or wrong content type is invalid_request", async () => {
    const client = await newClient();
    expect((await tokenRequest(client, { grant_type: "password" })).json.error).toBe("unsupported_grant_type");
    expect((await tokenRequest(client, { grant_type: "client_credentials" })).json.error).toBe("unsupported_grant_type");
    expect((await tokenRequest(client, {})).json.error).toBe("unsupported_grant_type");
    const repeated = await send("/oauth/token", { method: "POST", headers: FORM, body: `grant_type=refresh_token&grant_type=refresh_token&client_id=${client.clientId}` });
    expect(repeated.json.error).toBe("invalid_request");
    const wrong = await send("/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(wrong.status).toBe(415);
    const big = await send("/oauth/token", { method: "POST", headers: { ...FORM, "content-length": "9000" }, body: "x".repeat(9000) });
    expect(big.status).toBe(413);
  });

  test("every error body parses as an OAuth error", async () => {
    const { client } = await session();
    const res = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: "mfrt_" + "A".repeat(43) });
    expect(OAuthErrorResponseSchema.parse(res.json).error).toBe("invalid_grant");
  });
});

describe("client authentication", () => {
  test("client_secret_post and client_secret_basic work, and a wrong secret is invalid_client", async () => {
    for (const method of ["client_secret_post", "client_secret_basic"]) {
      const client = await newClient({ token_endpoint_auth_method: method });
      const flow = await consent(client);
      const bad = await codeGrant({ ...client, secret: "mfcs_" + "A".repeat(43) }, flow);
      expect([method, bad.status]).toEqual([method, method === "client_secret_basic" ? 401 : 400]);
      expect(bad.json.error).toBe("invalid_client");
      if (method === "client_secret_basic") expect(bad.headers.get("www-authenticate")).toContain("Basic");
      const ok = await codeGrant(client, flow);
      expect([method, ok.status]).toEqual([method, 200]);
    }
  });

  test("the method must be the registered one: no secret for a confidential client, a secret for a public one, the other method", async () => {
    const confidential = await newClient({ token_endpoint_auth_method: "client_secret_post" });
    const flow = await consent(confidential);
    expect((await codeGrant({ ...confidential, method: "none" }, flow)).json.error).toBe("invalid_client");
    expect((await codeGrant({ ...confidential, method: "client_secret_basic" }, flow)).json.error).toBe("invalid_client");
    const pub = await newClient();
    const flowPub = await consent(pub);
    expect((await codeGrant({ ...pub, method: "client_secret_post", secret: "mfcs_" + "A".repeat(43) }, flowPub)).json.error).toBe("invalid_client");
    expect((await codeGrant(pub, flowPub)).status).toBe(200);
  });

  test("an unknown, unapproved or revoked client is invalid_client; mixing methods is refused", async () => {
    const unknown: Registered = { clientId: "mfc_" + "B".repeat(22), secret: undefined, method: "none" };
    expect((await tokenRequest(unknown, { grant_type: "refresh_token", refresh_token: "x" })).json.error).toBe("invalid_client");
    const unapproved = await newClient();
    expect((await tokenRequest(unapproved, { grant_type: "refresh_token", refresh_token: "x" })).json.error).toBe("invalid_client");
    const { client } = await session();
    env.server.oauth.revokeClient(client.clientId);
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: "x" })).json.error).toBe("invalid_client");

    const confidential = await newClient({ token_endpoint_auth_method: "client_secret_basic" });
    await consent(confidential);
    const both = await tokenRequest(confidential, { grant_type: "refresh_token", refresh_token: "x", client_secret: confidential.secret as string });
    expect(both.json.error).toBe("invalid_client");
    const mismatched = await tokenRequest(confidential, { grant_type: "refresh_token", refresh_token: "x", client_id: "mfc_" + "C".repeat(22) });
    expect(mismatched.json.error).toBe("invalid_client");
  });

  test("the token endpoint is rate limited per address", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { tokenPerIpPerMinute: 3 } } });
    const client = await newClient();
    const hit = () => tokenRequest(client, { grant_type: "refresh_token", refresh_token: "x" }, {}, "203.0.113.4");
    for (let i = 0; i < 3; i++) expect((await hit()).status).toBe(400);
    const limited = await hit();
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe("temporarily_unavailable");
    expect(limited.headers.get("retry-after")).toBe("60");
    env.clock.now += 61_000;
    expect((await hit()).status).toBe(400);
  });
});

describe("token endpoint: refresh_token", () => {
  test("rotates the pair; the old refresh token is dead and its reuse revokes the grant", async () => {
    const { client, tokens } = await session();
    const next = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource: RESOURCE });
    expect(next.status).toBe(200);
    expect(next.json.refresh_token).not.toBe(tokens.refresh_token);
    expect(env.server.oauth.authenticateAccess(next.json.access_token, RESOURCE)).toBeDefined();

    const replay = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe("invalid_grant");
    expect(env.server.oauth.authenticateAccess(next.json.access_token, RESOURCE)).toBeUndefined();
    const reuseRow = env.storage.sqlite.query("SELECT revoke_reason FROM oauth_grants").get() as { revoke_reason: string };
    expect(reuseRow.revoke_reason).toBe("refresh_reuse");
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: next.json.refresh_token })).json.error).toBe("invalid_grant");
  });

  test("a wrong resource is invalid_target; another client's or a malformed token is invalid_grant", async () => {
    const { client, tokens } = await session();
    const wrong = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource: "https://other.example/mcp" });
    expect(wrong.json.error).toBe("invalid_target");
    const other = await newClient();
    await consent(other);
    expect((await tokenRequest(other, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json.error).toBe("invalid_grant");
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: "nonsense" })).json.error).toBe("invalid_grant");
    expect((await tokenRequest(client, { grant_type: "refresh_token" })).json.error).toBe("invalid_request");
    // none of that consumed the real token
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(200);
  });

  test("a refresh token expires 30 days after issue", async () => {
    const { client, tokens } = await session();
    env.clock.now += 30 * 24 * 60 * MINUTE;
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json.error).toBe("invalid_grant");
  });
});

describe("revocation endpoint", () => {
  const revoke = (client: Registered, token: string, extra: Record<string, string> = {}) => {
    const auth = clientAuth(client);
    return send("/oauth/revoke", { method: "POST", headers: { ...FORM, ...auth.headers }, body: form({ ...auth.fields, token, ...extra }) });
  };

  test("revoking either token ends the whole grant, and always answers 200", async () => {
    const { client, tokens } = await session();
    const res = await revoke(client, tokens.access_token, { token_type_hint: "access_token" });
    expect(res.status).toBe(200);
    expect(res.text).toBe("");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(env.server.oauth.authenticateAccess(tokens.access_token, RESOURCE)).toBeUndefined();
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json.error).toBe("invalid_grant");
    const row = env.storage.sqlite.query("SELECT revoke_reason FROM oauth_grants").get() as { revoke_reason: string };
    expect(row.revoke_reason).toBe("client");
    // unknown and already-revoked tokens look the same
    expect((await revoke(client, tokens.refresh_token)).status).toBe(200);
    expect((await revoke(client, "mfat_" + "A".repeat(43))).status).toBe(200);
    expect((await revoke(client, "garbage")).status).toBe(200);
  });

  test("another client cannot revoke a token (still 200, no effect); authentication is required", async () => {
    const { tokens } = await session();
    const other = await newClient({ token_endpoint_auth_method: "client_secret_post" });
    await consent(other);
    expect((await revoke(other, tokens.access_token)).status).toBe(200);
    expect(env.server.oauth.authenticateAccess(tokens.access_token, RESOURCE)).toBeDefined();
    const anonymous = await send("/oauth/revoke", { method: "POST", headers: FORM, body: form({ token: tokens.access_token }) });
    expect(anonymous.status).toBe(400);
    expect(anonymous.json.error).toBe("invalid_client");
    expect(env.server.oauth.authenticateAccess(tokens.access_token, RESOURCE)).toBeDefined();
    const { client } = await session();
    expect((await revoke(client, "")).json.error).toBe("invalid_request");
  });
});

describe("CORS, methods and headers", () => {
  test("discovery, registration, token and revocation answer preflight with *; authorize does not", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", "/oauth/register", "/oauth/token", "/oauth/revoke"]) {
      const res = await send(path, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } });
      expect([path, res.status]).toEqual([path, 204]);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
    }
    const authorize = await send("/oauth/authorize", { method: "OPTIONS" });
    expect(authorize.status).toBe(405);
    expect(authorize.headers.get("access-control-allow-origin")).toBeNull();
    const page = await send("/oauth/authorize?client_id=x");
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("wrong methods answer 405 with Allow", async () => {
    expect((await send("/oauth/token")).status).toBe(405);
    expect((await send("/oauth/token")).headers.get("allow")).toBe("POST");
    expect((await send("/oauth/register", { method: "PUT" })).status).toBe(405);
    expect((await send("/.well-known/oauth-authorization-server", { method: "POST" })).status).toBe(405);
    expect((await send("/oauth/authorize", { method: "DELETE" })).headers.get("allow")).toBe("GET, POST");
    expect((await send("/oauth/unknown")).status).toBe(404);
  });
});

describe("secrets", () => {
  test("no token, code or secret appears in any Location header other than the code", async () => {
    const seen: string[] = [];
    const record = (res: Reply) => {
      const location = res.headers.get("location");
      if (location !== null) seen.push(location);
    };
    const confidential = await newClient({ token_endpoint_auth_method: "client_secret_basic" });
    const flow = await consent(confidential);
    seen.push(flow.location.toString());
    const tokens = await codeGrant(confidential, flow);
    record(tokens);
    const denied = await submit(await begin(confidential), { decision: "deny" });
    record(denied);
    record(await begin(confidential, { code_challenge_method: "plain" }));
    record(await send(`/oauth/authorize?client_id=${confidential.clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=token`));
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const location of seen) {
      expect(location).not.toMatch(/mfat_|mfrt_|mfcs_|access_token|refresh_token|client_secret|password/);
      expect(location).not.toContain(OPERATOR_PASSWORD.replaceAll(" ", "+"));
      expect(location).not.toContain(tokens.json.access_token);
      for (const key of new URL(location).searchParams.keys()) expect(["code", "state", "iss", "error", "error_description"]).toContain(key);
    }
  });

  test("a failing password check reports only a name to the error log, never the password, and answers a fixed page", async () => {
    await env.cleanup();
    await boot({
      oauthTuning: {
        verifyPassword: async (password) => {
          throw new Error(`argon2 exploded while checking ${password}`);
        },
      },
    });
    const client = await newClient();
    const page = await begin(client);
    const res = await submit(page, { password: "Sup3r-secret-pw!" });
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("Sup3r-secret-pw!");
    const logged = JSON.stringify(env.internalErrors.map((e) => ({ message: (e as Error).message, name: (e as Error).name, stack: (e as Error).stack, cause: (e as Error).cause })));
    expect(env.internalErrors).toHaveLength(1);
    expect(logged).not.toContain("Sup3r-secret-pw!");
    expect(logged).not.toContain("exploded");
    env.internalErrors.length = 0;
  });

  test("a storage failure inside a handler is reported without request data and answers a fixed 500", async () => {
    const { client, tokens } = await session();
    env.storage.sqlite.exec("DROP TRIGGER oauth_tokens_guard_update");
    env.storage.sqlite.exec("CREATE TRIGGER boom BEFORE UPDATE ON oauth_tokens BEGIN SELECT RAISE(ABORT, 'secret detail ' || NEW.token_hash); END");
    const res = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(res.status).toBe(500);
    expect(res.json.error).toBe("server_error");
    expect(res.text).not.toContain("secret detail");
    expect(env.internalErrors).toHaveLength(1);
    expect(JSON.stringify((env.internalErrors[0] as Error).message)).not.toMatch(/secret detail|mfrt_|[0-9a-f]{64}/);
    env.internalErrors.length = 0;
  });

  test("the operator password and its hash never appear in any response, header or audit row", async () => {
    const client = await newClient();
    const page = await begin(client);
    const wrong = await submit(page, { password: "hunter2hunter2" });
    const right = await submit(page);
    const dump = JSON.stringify([page.text, wrong.text, [...wrong.headers], [...right.headers], env.storage.sqlite.query("SELECT * FROM oauth_audit").all()]);
    expect(dump).not.toContain(OPERATOR_PASSWORD);
    expect(dump).not.toContain("hunter2hunter2");
    expect(dump).not.toContain("$argon2");
  });
});

describe("OAuth tokens are not API tokens", () => {
  test("an mfat_ access token gets a 401 at /v1, like any unknown credential", async () => {
    const { tokens } = await session();
    const created = await createProject(env);
    for (const [method, path] of [
      ["POST", "/v1/projects"],
      ["GET", `/v1/projects/${created.id}/releases`],
    ] as const) {
      const res = await api(env.server, path, tokens.access_token, method);
      expect([path, res.status]).toEqual([path, 401]);
    }
    expect((await api(env.server, `/v1/projects/${created.id}/releases`, env.adminToken)).status).toBe(200);
  });
});

// ---- audit findings (M1-M3, L3-L5) ---------------------------------------------------------------

/** `times` wrong passwords from one address (3 per pending request, so a new page when needed). */
async function failFrom(client: Registered, times: number, ip: string, headersFor: (i: number) => Record<string, string> = () => ({})): Promise<Reply> {
  let last: Reply | undefined;
  let page = await begin(client, {}, ip);
  let attempts = 0;
  for (let i = 0; i < times; i++) {
    if (attempts === 3) {
      page = await begin(client, {}, ip);
      attempts = 0;
    }
    last = await submit(page, { password: "wrong" }, headersFor(i), ip);
    attempts += 1;
  }
  return last as Reply;
}

describe("M1: the login lockout is per address bucket, with a global ceiling", () => {
  test("an attacker's bucket is locked, a whole /24 shares it, and the operator's own address still signs in", async () => {
    const client = await approvedClient();
    const locked = await failFrom(client, 5, "203.0.113.9");
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("900");
    // the same /24 is the same bucket, for new requests and for the right password
    const sameBucket = await begin(client, {}, "203.0.113.200");
    expect(sameBucket.status).toBe(429);
    expect(sameBucket.headers.get("retry-after")).toBe("900");
    // another address is untouched and can sign in at once
    const mine = await begin(client, {}, "198.51.100.7");
    expect(mine.status).toBe(200);
    expect((await submit(mine, {}, {}, "198.51.100.7")).status).toBe(303);
    // the attacker's bucket stays locked
    expect((await begin(client, {}, "203.0.113.1")).status).toBe(429);
  });

  test("IPv6 addresses are bucketed by /48", async () => {
    const client = await approvedClient();
    expect((await failFrom(client, 5, "2001:db8:1:1::5")).status).toBe(429);
    expect((await begin(client, {}, "2001:db8:1:ffff::9")).status).toBe(429);
    expect((await begin(client, {}, "2001:db8:2::9")).status).toBe(200);
  });

  test("each bucket doubles on its own, and a success elsewhere resets nothing of another bucket's failures", async () => {
    await env.cleanup();
    await boot({ oauthTuning: memoizeWrongFixture() });
    const client = await approvedClient();
    expect((await failFrom(client, 5, "203.0.113.9")).headers.get("retry-after")).toBe("900");
    env.clock.now += 901_000;
    expect((await failFrom(client, 5, "203.0.113.9")).headers.get("retry-after")).toBe("1800");
    // another bucket starts at 15 minutes
    expect((await failFrom(client, 5, "198.51.100.9")).headers.get("retry-after")).toBe("900");

    // four failures in bucket C, a success in bucket D, one more failure in C: C is locked
    await failFrom(client, 4, "192.0.2.9");
    const d = await begin(client, {}, "100.64.0.9");
    expect((await submit(d, {}, {}, "100.64.0.9")).status).toBe(303);
    expect((await failFrom(client, 1, "192.0.2.9")).status).toBe(429);
  });

  test("a correct password already in flight when the fifth wrong one locks the bucket is refused, and grants nothing", async () => {
    const client = await newClient();
    const first = await begin(client, {}, "203.0.113.9");
    const second = await begin(client, {}, "203.0.113.9");
    // two pending requests (three attempts each): five wrong passwords and then the right one, all submitted together
    const replies = await Promise.all([
      submit(first, { password: "wrong" }, {}, "203.0.113.9"),
      submit(first, { password: "wrong" }, {}, "203.0.113.9"),
      submit(first, { password: "wrong" }, {}, "203.0.113.9"),
      submit(second, { password: "wrong" }, {}, "203.0.113.9"),
      submit(second, { password: "wrong" }, {}, "203.0.113.9"),
      submit(second, {}, {}, "203.0.113.9"), // the correct operator password
    ]);
    expect(replies.map((r) => r.status)).toEqual([403, 403, 403, 403, 429, 429]);
    expect(replies[5]?.headers.get("location")).toBeNull();
    expect(env.storage.sqlite.query("SELECT 1 FROM oauth_audit WHERE event = 'consent_granted'").all()).toHaveLength(0);
    expect(env.storage.sqlite.query("SELECT 1 FROM oauth_grants").all()).toHaveLength(0);
    expect((await begin(client, {}, "203.0.113.9")).status).toBe(429);
  });

  test("addresses behind an untrusted peer cannot choose their bucket with X-Forwarded-For", async () => {
    const client = await approvedClient();
    const locked = await failFrom(client, 5, "203.0.113.9", (i) => ({ "x-forwarded-for": `198.51.100.${i}` }));
    expect(locked.status).toBe(429);
    expect((await begin(client, {}, "203.0.113.9")).status).toBe(429);
  });

  test("the global ceiling refuses every bucket once too many failures arrived within an hour, then eases", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { globalFailuresPerHour: 6 } } });
    const client = await approvedClient();
    for (let i = 0; i < 6; i++) expect((await failFrom(client, 1, `203.0.${i}.9`)).status).toBe(403); // one failure each: no bucket is locked
    const refused = await begin(client, {}, "198.51.100.77");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(3600);
    env.clock.now += 3601_000;
    const later = await begin(client, {}, "198.51.100.77");
    expect(later.status).toBe(200);
    expect((await submit(later, {}, {}, "198.51.100.77")).status).toBe(303);
  });

  test("the default ceiling is 50 failures an hour", async () => {
    await env.cleanup();
    await boot({ oauthTuning: memoizeWrongFixture() });
    const client = await approvedClient();
    for (let i = 0; i < 49; i++) await failFrom(client, 1, `10.${i}.0.9`);
    expect((await begin(client, {}, "198.51.100.77")).status).toBe(200);
    await failFrom(client, 1, "10.200.0.9");
    expect((await begin(client, {}, "198.51.100.77")).status).toBe(429);
  });

  test("a restart rebuilds each bucket from the audit log, not one global lock", async () => {
    const client = await approvedClient();
    await failFrom(client, 5, "203.0.113.9");
    const restarted = createOAuthServer({
      issuer: ISSUER,
      resource: RESOURCE,
      store: new OAuthStore(env.storage.db, { clock: () => env.clock.now }),
      projects: noProjects,
      operatorPasswordHash: "unused",
      trustedProxies: new Set(),
      now: () => env.clock.now,
      onInternalError: () => undefined,
    });
    const params = new URLSearchParams({ response_type: "code", client_id: client.clientId, redirect_uri: REDIRECT, code_challenge: challengeOf("v".repeat(43)), code_challenge_method: "S256" });
    const at = (ip: string) => restarted.handle(new Request(`http://${MGMT}/oauth/authorize?${params}`), peer(ip));
    expect((await at("203.0.113.50"))?.status).toBe(429);
    expect((await at("198.51.100.50"))?.status).toBe(200);
  });
});

describe("M1: operator unlock", () => {
  async function lockedBucket() {
    const client = await approvedClient();
    expect((await failFrom(client, 5, "203.0.113.9")).status).toBe(429);
    expect((await begin(client, {}, "203.0.113.9")).status).toBe(429);
    return client;
  }

  test("POST /v1/oauth/unlock with an admin mfk_ token clears every lock and is audited", async () => {
    const client = await lockedBucket();
    const res = await api(env.server, "/v1/oauth/unlock", env.adminToken, "POST");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ unlocked: true });
    const page = await begin(client, {}, "203.0.113.9");
    expect(page.status).toBe(200);
    expect((await submit(page, {}, {}, "203.0.113.9")).status).toBe(303);
    expect(env.server.oauth.latestUnlockId()).toBeGreaterThan(0);
    expect(env.storage.sqlite.query("SELECT event FROM oauth_audit WHERE event = 'unlock'").all()).toHaveLength(1);
  });

  test("the failure counts restart from zero after an unlock", async () => {
    const client = await approvedClient();
    await failFrom(client, 4, "203.0.113.9");
    await api(env.server, "/v1/oauth/unlock", env.adminToken, "POST");
    expect((await failFrom(client, 1, "203.0.113.9")).status).toBe(403); // the fifth overall, the first since the unlock
    expect((await begin(client, {}, "203.0.113.9")).status).toBe(200);
  });

  test("only an admin mfk_ token may unlock: a project token, an OAuth token, no token and a stray mfi_ are refused", async () => {
    await lockedBucket();
    const project = await createProject(env);
    expect((await api(env.server, "/v1/oauth/unlock", project.token, "POST")).status).toBe(403);
    expect((await api(env.server, "/v1/oauth/unlock", undefined, "POST")).status).toBe(401);
    expect((await api(env.server, "/v1/oauth/unlock", "mfat_" + "A".repeat(43), "POST")).status).toBe(401);
    expect((await api(env.server, "/v1/oauth/unlock", "mfi_" + "A".repeat(43), "POST")).status).toBe(401);
    expect(env.storage.sqlite.query("SELECT count(*) AS n FROM oauth_audit WHERE event = 'unlock'").get()).toEqual({ n: 0 });
    expect((await api(env.server, "/v1/oauth/unlock", env.adminToken, "GET")).status).toBe(404); // POST only
  });

  test("an unlock written to the audit log by another process (the CLI) takes effect on the running server at once", async () => {
    const client = await lockedBucket();
    env.server.oauth.audit({ event: "unlock" }); // what `manyforge unlock` does
    expect((await begin(client, {}, "203.0.113.9")).status).toBe(200);
  });

  test("a restart respects an unlock: older failures are forgotten, later ones count", async () => {
    const client = await approvedClient();
    const build = () =>
      createOAuthServer({
        issuer: ISSUER,
        resource: RESOURCE,
        store: new OAuthStore(env.storage.db, { clock: () => env.clock.now }),
        projects: noProjects,
        operatorPasswordHash: "unused",
        trustedProxies: new Set(),
        now: () => env.clock.now,
        onInternalError: () => undefined,
      });
    const params = new URLSearchParams({ response_type: "code", client_id: client.clientId, redirect_uri: REDIRECT, code_challenge: challengeOf("v".repeat(43)), code_challenge_method: "S256" });
    const status = async (server: ReturnType<typeof build>) => (await server.handle(new Request(`http://${MGMT}/oauth/authorize?${params}`), peer("203.0.113.9")))?.status;
    for (let i = 0; i < 5; i++) env.server.oauth.audit({ event: "login_failed", ipBucket: "203.0.113.0/24" });
    expect(await status(build())).toBe(429); // locked by the failures alone
    env.server.oauth.audit({ event: "unlock" });
    expect(await status(build())).toBe(200); // the unlock is in the log: forgotten
    for (let i = 0; i < 4; i++) env.server.oauth.audit({ event: "login_failed", ipBucket: "203.0.113.0/24" });
    expect(await status(build())).toBe(200); // four since the unlock: not locked
    env.server.oauth.audit({ event: "login_failed", ipBucket: "203.0.113.0/24" });
    expect(await status(build())).toBe(429); // the fifth since the unlock
  });
});

describe("M2: an unapproved client never gets a redirect", () => {
  const base = (client: Registered, over: Record<string, string> = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT,
      state: "xyz",
      code_challenge: challengeOf("v".repeat(43)),
      code_challenge_method: "S256",
      resource: RESOURCE,
      ...over,
    });
  const without = (params: URLSearchParams, key: string) => {
    params.delete(key);
    return params;
  };

  test.each([
    ["plain PKCE", (p: URLSearchParams) => (p.set("code_challenge_method", "plain"), p)],
    ["no PKCE method", (p: URLSearchParams) => without(p, "code_challenge_method")],
    ["no challenge", (p: URLSearchParams) => without(p, "code_challenge")],
    ["a malformed challenge", (p: URLSearchParams) => (p.set("code_challenge", "short"), p)],
    ["response_type token", (p: URLSearchParams) => (p.set("response_type", "token"), p)],
    ["a wrong resource", (p: URLSearchParams) => (p.set("resource", "https://other.example/mcp"), p)],
    ["a repeated resource", (p: URLSearchParams) => (p.append("resource", RESOURCE), p.append("resource", RESOURCE), p)],
    ["an oversized state", (p: URLSearchParams) => (p.set("state", "s".repeat(600)), p)],
    ["a repeated state", (p: URLSearchParams) => (p.append("state", "again"), p)],
  ])("%s renders an error page with no Location header", async (_name, tweak) => {
    const client = await newClient();
    const res = await send(`/oauth/authorize?${tweak(base(client))}`);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(res.text).not.toContain("<form");
    expect(res.text).not.toContain("xyz"); // the state is not echoed into the page either
  });

  test("the same requests redirect once the client has been approved", async () => {
    const client = await approvedClient();
    for (const tweak of [(p: URLSearchParams) => (p.set("code_challenge_method", "plain"), p), (p: URLSearchParams) => (p.set("response_type", "token"), p)]) {
      const res = await send(`/oauth/authorize?${tweak(base(client))}`);
      expect(res.status).toBe(303);
      expect(locationOf(res).searchParams.get("iss")).toBe(ISSUER);
    }
  });

  test("Deny for an unapproved client is a page, not a redirect, and is not audited", async () => {
    const client = await newClient();
    const page = await begin(client);
    const res = await submit(page, { decision: "deny", password: "" });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.text).toContain("You denied");
    expect(res.headers.get("set-cookie")).toMatch(/__Host-mf_consent=;.*Max-Age=0/);
    const events = env.storage.sqlite.query("SELECT event FROM oauth_audit").all() as { event: string }[];
    expect(events.map((e) => e.event)).toEqual(["client_registered"]); // no consent_denied for a client nobody approved
    expect((await submit(page)).status).toBe(403); // the pending request is gone
  });

  test("an unapproved client that is approved by a later consent can then be redirected", async () => {
    const client = await newClient();
    const first = await begin(client);
    expect((await submit(first, { decision: "deny", password: "" })).headers.get("location")).toBeNull();
    await consent(client);
    const denied = await submit(await begin(client), { decision: "deny", password: "" });
    expect(locationOf(denied).searchParams.get("error")).toBe("access_denied");
  });
});

describe("M3: nothing about projects before the password", () => {
  test("the page before the password names no project, and a right and a wrong project id look the same until the password is right", async () => {
    const created = await createProject(env);
    const client = await newClient();
    const page = await begin(client);
    expect(page.text).not.toContain(created.id);
    const strip = (text: string) => text.replace(/value="[^"]*"/g, 'value=""');
    const existing = await submit(await begin(client), { password: "wrong", scope: `project:${created.id}` });
    const missing = await submit(await begin(client), { password: "wrong", scope: "project:prj_00000000-0000-4000-8000-000000000000" });
    expect(existing.status).toBe(missing.status);
    expect(strip(existing.text)).toBe(strip(missing.text));
    expect(existing.text).not.toContain(created.id);
    // with the right password the choice is honoured; an unknown id is then reported
    expect((await submit(await begin(client), { scope: `project:${created.id}` })).status).toBe(303);
    const unknown = await submit(await begin(client), { scope: "project:prj_00000000-0000-4000-8000-000000000000" });
    expect(unknown.status).toBe(400);
    expect(unknown.text).toContain("No project has that id");
  });

  test("all projects is still a choice, and the project id field is required only for a single project", async () => {
    const client = await newClient();
    const flow = await consent(client, "admin");
    const tokens = await codeGrant(client, flow);
    expect(env.server.oauth.authenticateAccess(tokens.json.access_token, RESOURCE)?.scope).toEqual({ kind: "admin" });
    const page = await begin(client);
    const noId = await send("/oauth/authorize", {
      method: "POST",
      headers: { ...FORM, ...SAME_ORIGIN, cookie: page.cookie },
      body: form({ rid: page.rid, csrf: page.csrf, scope: "project", project_id: "", password: OPERATOR_PASSWORD, decision: "allow" }),
    });
    expect(noId.status).toBe(400);
    expect(noId.text).toContain("Enter the id of the project");
    // an id field sent with scope=admin is ignored
    const ignored = await send("/oauth/authorize", {
      method: "POST",
      headers: { ...FORM, ...SAME_ORIGIN, cookie: page.cookie },
      body: form({ rid: page.rid, csrf: page.csrf, scope: "admin", project_id: "prj_x", password: OPERATOR_PASSWORD, decision: "allow" }),
    });
    expect(ignored.status).toBe(303);
  });

  test("the project list is never read to build the page (listProjects is not called)", async () => {
    let listed = 0;
    const countingProjects = { listProjects: () => (listed += 1, []), projectExists: () => false };
    const server = createOAuthServer({
      issuer: ISSUER,
      resource: RESOURCE,
      store: new OAuthStore(env.storage.db, { clock: () => env.clock.now }),
      projects: countingProjects,
      operatorPasswordHash: "unused",
      trustedProxies: new Set(),
      now: () => env.clock.now,
      onInternalError: () => undefined,
    });
    const client = await newClient();
    const params = new URLSearchParams({ response_type: "code", client_id: client.clientId, redirect_uri: REDIRECT, code_challenge: challengeOf("v".repeat(43)), code_challenge_method: "S256" });
    expect((await server.handle(new Request(`http://${MGMT}/oauth/authorize?${params}`)))?.status).toBe(200);
    expect(listed).toBe(0);
  });
});

describe("L3: authorize volume", () => {
  test("a global limit on authorize GETs and POSTs applies across addresses", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { authorizeGetGlobalPer15Min: 4, authorizePostGlobalPer15Min: 3 } } });
    const client = await approvedClient(); // 1 GET + 1 POST
    const get = (ip: string) => begin(client, {}, ip);
    expect((await get("203.0.113.1")).status).toBe(200); // GET 2
    expect((await get("198.51.100.1")).status).toBe(200); // GET 3
    expect((await get("192.0.2.1")).status).toBe(200); // GET 4
    const limited = await get("100.64.0.1"); // another address, same global budget
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    env.clock.now += 15 * 60_000 + 1000;
    const page = await get("100.64.0.2");
    expect(page.status).toBe(200);
    expect((await submit(page, { password: "wrong" }, {}, "203.0.113.1")).status).toBe(403); // POST 1 of the new window
    expect((await submit(page, { password: "wrong" }, {}, "198.51.100.1")).status).toBe(403); // POST 2
    expect((await submit(page, { password: "wrong" }, {}, "192.0.2.1")).status).toBe(403); // POST 3
    expect((await submit(page, { password: "wrong" }, {}, "100.64.0.1")).status).toBe(429); // POST 4: over the global limit
  });

  test("consent_denied is audited for an approved client only", async () => {
    const approved = await approvedClient();
    const stranger = await newClient();
    await submit(await begin(approved), { decision: "deny", password: "" });
    await submit(await begin(stranger), { decision: "deny", password: "" });
    const denied = env.storage.sqlite.query("SELECT client_id FROM oauth_audit WHERE event = 'consent_denied'").all() as { client_id: string }[];
    expect(denied).toEqual([{ client_id: approved.clientId }]);
  });
});

describe("L4: pending requests are capped per client and per address", () => {
  test("a client over its cap loses its oldest pending request, not other clients'", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { maxPendingPerClient: 3, maxPendingPerIp: 100 } } });
    const noisy = await newClient();
    const quiet = await newClient();
    const bystander = await begin(quiet);
    const pages: Begun[] = [];
    for (let i = 0; i < 5; i++) pages.push(await begin(noisy));
    expect((await submit(pages[0] as Begun)).status).toBe(403); // evicted
    expect((await submit(pages[1] as Begun)).status).toBe(403); // evicted
    expect((await submit(pages[4] as Begun)).status).toBe(303); // the newest survive
    expect((await submit(bystander)).status).toBe(303); // someone else's request was never touched
  });

  test("an address over its cap loses its own oldest pending requests only", async () => {
    await env.cleanup();
    await boot({ oauthTuning: { limits: { maxPendingPerClient: 100, maxPendingPerIp: 2 } } });
    const a = await newClient();
    const b = await newClient();
    const other = await begin(a, {}, "198.51.100.1");
    const first = await begin(a, {}, "203.0.113.1");
    await begin(b, {}, "203.0.113.2"); // the same /24 or not, the key is the exact address
    await begin(b, {}, "203.0.113.1");
    await begin(b, {}, "203.0.113.1");
    expect((await submit(first, {}, {}, "203.0.113.1")).status).toBe(403);
    expect((await submit(other, {}, {}, "198.51.100.1")).status).toBe(303);
  });
});

describe("L5: registered grant types", () => {
  test("omitted grant_types default to authorization_code and refresh_token, and the response says so", async () => {
    const res = await register({ grant_types: undefined });
    expect(res.status).toBe(201);
    expect(res.json.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(env.server.oauth.getClient(res.json.client_id)?.grantTypes).toEqual(["authorization_code", "refresh_token"]);
  });

  test("a client that registered only authorization_code gets no refresh token and cannot refresh", async () => {
    const client = await newClient({ grant_types: ["authorization_code"] });
    expect(env.server.oauth.getClient(client.clientId)?.grantTypes).toEqual(["authorization_code"]);
    const flow = await consent(client);
    const tokens = await codeGrant(client, flow);
    expect(tokens.status).toBe(200);
    expect(tokens.json.access_token).toMatch(/^mfat_/);
    expect(tokens.json.refresh_token).toBeUndefined();
    expect(env.storage.sqlite.query("SELECT kind FROM oauth_tokens").all()).toEqual([{ kind: "access" }]);
    const refreshed = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: "mfrt_" + "A".repeat(43) });
    expect(refreshed.status).toBe(400);
    expect(refreshed.json.error).toBe("unauthorized_client");
  });

  test("a client that registered both gets and uses a refresh token", async () => {
    const client = await newClient({ grant_types: ["authorization_code", "refresh_token"] });
    const tokens = await codeGrant(client, await consent(client));
    expect(tokens.json.refresh_token).toMatch(/^mfrt_/);
    expect((await tokenRequest(client, { grant_type: "refresh_token", refresh_token: tokens.json.refresh_token })).status).toBe(200);
  });

  test("the grant types are immutable after registration", async () => {
    const client = await newClient({ grant_types: ["authorization_code"] });
    expect(() => env.storage.sqlite.exec(`UPDATE oauth_clients SET grant_types = '["authorization_code","refresh_token"]' WHERE client_id = '${client.clientId}'`)).toThrow(/immutable/);
  });
});

describe("startup diagnostics", () => {
  test("the first request that carries a peer address logs that address once, and nothing else from the request", async () => {
    const seen: string[] = [];
    await env.cleanup();
    env = await setup({ mcp, observePeer: (address) => seen.push(address) });
    await send("/.well-known/oauth-authorization-server"); // no peer: nothing to log
    expect(seen).toEqual([]);
    await send("/.well-known/oauth-authorization-server", { ip: "172.18.0.5", headers: { "x-forwarded-for": "203.0.113.77", cookie: "secret=1", authorization: "Bearer mfat_x" } });
    await send("/.well-known/oauth-authorization-server", { ip: "10.9.9.9" });
    expect(seen).toEqual(["172.18.0.5"]);
  });
});
