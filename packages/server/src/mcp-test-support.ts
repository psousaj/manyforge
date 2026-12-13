/** Test helpers for the remote MCP endpoint: an in-memory OAuth client provider and the consent "browser". Tests only. */
import { randomBytes } from "node:crypto";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { MGMT, OPERATOR_PASSWORD, type Env } from "./test-support";

export const ISSUER = `https://${MGMT}`;
export const RESOURCE = `${ISSUER}/mcp`;
export const REDIRECT = "http://127.0.0.1:8123/cb";

/** A `fetch` that hands each request to the in-process server. */
export const serverFetch = (env: Env) => (url: string | URL, init?: RequestInit) => env.server.fetch(new Request(String(url), init));

/** An in-memory `OAuthClientProvider`: what a real MCP client keeps between its HTTP calls. */
export class Provider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier: string | undefined;
  authorizationUrl: URL | undefined;
  readonly stateValue = "state-" + randomBytes(6).toString("hex");
  readonly tokenHistory: OAuthTokens[] = [];
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [REDIRECT],
      client_name: "e2e agent",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }
  state() {
    return this.stateValue;
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
    this.tokenHistory.push(tokens);
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier as string;
  }
}

/** The browser leg: opens the authorization URL, types the password, returns the redirect target. */
export async function browser(env: Env, authorizationUrl: URL, scope: string): Promise<URL> {
  const inProcess = serverFetch(env);
  const page = await inProcess(authorizationUrl);
  if (page.status !== 200) throw new Error(`consent page answered ${page.status}`);
  const html = await page.text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] as string;
  const cookie = /(__Host-mf_consent=[^;]+)/.exec(page.headers.get("set-cookie") as string)?.[1] as string;
  const done = await inProcess(`${ISSUER}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, "sec-fetch-site": "same-origin", cookie },
    body: new URLSearchParams({ rid: field("rid"), csrf: field("csrf"), ...(scope.startsWith("project:") ? { scope: "project", project_id: scope.slice(8) } : { scope }), password: OPERATOR_PASSWORD, decision: "allow" }),
  });
  if (done.status !== 303) throw new Error(`consent answered ${done.status}`);
  return new URL(done.headers.get("location") as string);
}

export const connectWith = async (env: Env, provider: Provider) => {
  const client = new Client({ name: "e2e", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: provider, fetch: serverFetch(env) });
  await client.connect(transport);
  return { client, transport };
};

/** Runs the whole OAuth dance with the SDK client and returns a connected one. */
export async function authorizedClient(env: Env, scope = "admin") {
  const provider = new Provider();
  const first = new Client({ name: "e2e", version: "0.0.0" });
  const firstTransport = new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: provider, fetch: serverFetch(env) });
  const failure = await first.connect(firstTransport).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(failure instanceof UnauthorizedError)) throw new Error("expected the first connection to be unauthorized");
  const redirect = await browser(env, provider.authorizationUrl as URL, scope);
  await firstTransport.finishAuth(redirect.searchParams.get("code") as string);
  const { client, transport } = await connectWith(env, provider);
  return { provider, client, transport, redirect };
}

