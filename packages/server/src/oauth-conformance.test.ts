/**
 * Runs the authorization server against `oauth4webapi`, an independent, certified-conformant OAuth 2.x
 * client, so the flow is checked by code that did not share our reading of the RFCs: discovery
 * (RFC 8414) and its issuer check, dynamic registration (RFC 7591), the authorization response with
 * `iss` (RFC 9207), PKCE, resource indicators (RFC 8707), refresh rotation and revocation (RFC 7009).
 * The "browser" is played by hand: it GETs the consent page and POSTs the form with the operator password.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as oauth from "oauth4webapi";
import { DeploymentStore } from "@manyforge/storage";
import { MGMT, OPERATOR_PASSWORD, setup, testMcpConfig, type Env } from "./test-support";

const ISSUER = `https://${MGMT}`;
const RESOURCE = `${ISSUER}/mcp`;
const REDIRECT = "http://127.0.0.1:8123/cb";

let env: Env;
beforeEach(async () => {
  env = await setup({ mcp: await testMcpConfig() });
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

/** oauth4webapi insists on https; the in-process server is addressed over http, so rewrite the scheme. */
const inProcess = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
  env.server.fetch(new Request(String(input instanceof Request ? input.url : input).replace(/^https:/, "http:"), init));
const options = { [oauth.customFetch]: inProcess } as const;

async function discover() {
  const url = new URL(ISSUER);
  const response = await oauth.discoveryRequest(url, { algorithm: "oauth2", ...options });
  return oauth.processDiscoveryResponse(url, response);
}

/** The browser leg: open the authorization URL, enter the password, return where it redirected. */
async function browser(as: oauth.AuthorizationServer, clientId: string, verifier: string, state: string, scope = "admin"): Promise<URL> {
  const url = new URL(as.authorization_endpoint as string);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state,
    code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    resource: RESOURCE,
  }).toString();
  const page = await inProcess(url);
  expect(page.status).toBe(200);
  const html = await page.text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] as string;
  const cookie = /(__Host-mf_consent=[^;]+)/.exec(page.headers.get("set-cookie") as string)?.[1] as string;
  const done = await inProcess(new URL("/oauth/authorize", ISSUER), {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, "sec-fetch-site": "same-origin", cookie },
    body: new URLSearchParams({ rid: field("rid"), csrf: field("csrf"), ...(scope.startsWith("project:") ? { scope: "project", project_id: scope.slice(8) } : { scope }), password: OPERATOR_PASSWORD, decision: "allow" }),
  });
  expect(done.status).toBe(303);
  return new URL(done.headers.get("location") as string);
}

describe("oauth4webapi against the authorization server", () => {
  test("discovery passes the library's issuer and shape checks", async () => {
    const as = await discover();
    expect(as.issuer).toBe(ISSUER);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.authorization_response_iss_parameter_supported).toBe(true);
  });

  test("a public client: register, consent, code exchange with PKCE and resource, refresh rotation, revocation", async () => {
    const as = await discover();
    const registered = await oauth.processDynamicClientRegistrationResponse(
      await oauth.dynamicClientRegistrationRequest(as, { redirect_uris: [REDIRECT], client_name: "oauth4webapi", token_endpoint_auth_method: "none" }, options),
    );
    const client: oauth.Client = { client_id: registered.client_id as string };
    expect(registered.client_secret).toBeUndefined();

    const verifier = oauth.generateRandomCodeVerifier();
    const state = oauth.generateRandomState();
    const location = await browser(as, client.client_id, verifier, state);
    // validateAuthResponse enforces state and RFC 9207's iss, which the metadata says is supported
    const params = oauth.validateAuthResponse(as, client, location, state);

    const auth = oauth.None();
    const exchanged = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await oauth.authorizationCodeGrantRequest(as, client, auth, params, REDIRECT, verifier, { additionalParameters: { resource: RESOURCE }, ...options }),
    );
    expect(exchanged.token_type).toBe("bearer");
    expect(exchanged.access_token).toMatch(/^mfat_/);
    expect(env.server.oauth.authenticateAccess(exchanged.access_token, RESOURCE)?.scope).toEqual({ kind: "admin" });

    const refreshed = await oauth.processRefreshTokenResponse(
      as,
      client,
      await oauth.refreshTokenGrantRequest(as, client, auth, exchanged.refresh_token as string, { additionalParameters: { resource: RESOURCE }, ...options }),
    );
    expect(refreshed.refresh_token).not.toBe(exchanged.refresh_token);
    expect(env.server.oauth.authenticateAccess(refreshed.access_token, RESOURCE)).toBeDefined();

    // replaying the rotated-out refresh token is an invalid_grant to the library, and kills the grant
    await expect(
      oauth.processRefreshTokenResponse(as, client, await oauth.refreshTokenGrantRequest(as, client, auth, exchanged.refresh_token as string, options)),
    ).rejects.toMatchObject({ error: "invalid_grant" });
    expect(env.server.oauth.authenticateAccess(refreshed.access_token, RESOURCE)).toBeUndefined();
  });

  test("a confidential client with client_secret_basic, then revocation", async () => {
    const as = await discover();
    const registered = await oauth.processDynamicClientRegistrationResponse(
      await oauth.dynamicClientRegistrationRequest(as, { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }, options),
    );
    const client: oauth.Client = { client_id: registered.client_id as string };
    const auth = oauth.ClientSecretBasic(registered.client_secret as string);
    const verifier = oauth.generateRandomCodeVerifier();
    const state = oauth.generateRandomState();
    const params = oauth.validateAuthResponse(as, client, await browser(as, client.client_id, verifier, state), state);
    const tokens = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await oauth.authorizationCodeGrantRequest(as, client, auth, params, REDIRECT, verifier, { additionalParameters: { resource: RESOURCE }, ...options }),
    );
    await oauth.processRevocationResponse(await oauth.revocationRequest(as, client, auth, tokens.access_token, options));
    expect(env.server.oauth.authenticateAccess(tokens.access_token, RESOURCE)).toBeUndefined();
    await expect(
      oauth.processRefreshTokenResponse(as, client, await oauth.refreshTokenGrantRequest(as, client, auth, tokens.refresh_token as string, options)),
    ).rejects.toMatchObject({ error: "invalid_grant" });
  });

  test("the library refuses a response whose iss is not the issuer, and a wrong state", async () => {
    const as = await discover();
    const registered = await oauth.processDynamicClientRegistrationResponse(
      await oauth.dynamicClientRegistrationRequest(as, { redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }, options),
    );
    const client: oauth.Client = { client_id: registered.client_id as string };
    const verifier = oauth.generateRandomCodeVerifier();
    const state = oauth.generateRandomState();
    const location = await browser(as, client.client_id, verifier, state);
    expect(location.searchParams.get("iss")).toBe(ISSUER);
    const forged = new URL(location);
    forged.searchParams.set("iss", "https://evil.example");
    expect(() => oauth.validateAuthResponse(as, client, forged, state)).toThrow();
    expect(() => oauth.validateAuthResponse(as, client, location, "another-state")).toThrow();
    const missing = new URL(location);
    missing.searchParams.delete("iss");
    expect(() => oauth.validateAuthResponse(as, client, missing, state)).toThrow();
  });

  test("a project-narrowed consent produces a project-scoped grant", async () => {
    const as = await discover();
    const projectId = new DeploymentStore(env.storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    const registered = await oauth.processDynamicClientRegistrationResponse(
      await oauth.dynamicClientRegistrationRequest(as, { redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }, options),
    );
    const client: oauth.Client = { client_id: registered.client_id as string };
    const verifier = oauth.generateRandomCodeVerifier();
    const state = oauth.generateRandomState();
    const params = oauth.validateAuthResponse(as, client, await browser(as, client.client_id, verifier, state, `project:${projectId}`), state);
    const tokens = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), params, REDIRECT, verifier, { additionalParameters: { resource: RESOURCE }, ...options }),
    );
    expect(env.server.oauth.authenticateAccess(tokens.access_token, RESOURCE)?.scope).toEqual({ kind: "project", projectId });
  });
});
