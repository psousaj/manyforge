import { describe, expect, it } from "vitest";
import { AUTH_BASE_PATH, AUTH_ENDPOINTS, endpointUrl, PROVIDER_SETUP, siteOriginOf, SNIPPETS, SSR_STATE_HEADER, SSR_USER_HEADER } from "./auth-guide";
import { databaseSnippet, poolSize } from "./database-guide";

describe("auth guide", () => {
  it("endpoints are the documented /api/auth paths, made absolute from the authUrl the API returns", () => {
    expect(AUTH_BASE_PATH).toBe("/api/auth");
    expect(AUTH_ENDPOINTS.map((e) => `${e.method} ${e.path}`)).toEqual(["POST /sign-up/email", "POST /sign-in/email", "GET /get-session", "GET /mf/config"]);
    expect(endpointUrl("https://s-abc.sites.example/api/auth", "/get-session")).toBe("https://s-abc.sites.example/api/auth/get-session");
    expect(endpointUrl("https://s-abc.sites.example/api/auth/", "/mf/config")).toBe("https://s-abc.sites.example/api/auth/mf/config");
    expect(siteOriginOf("https://www.loja.com.br/api/auth")).toBe("https://www.loja.com.br");
    expect(siteOriginOf("not a url")).toBeNull();
  });

  it("the SSR snippets use the synchronous getUser of @manyforge/auth/server, not hand-decoded headers", () => {
    expect(SSR_STATE_HEADER).toBe("x-manyforge-auth-state");
    expect(SSR_USER_HEADER).toBe("x-manyforge-auth-user");
    expect(SNIPPETS.ssrUser).toContain('import { getUser, type GatewayUser } from "@manyforge/auth/server"');
    // A function over the request, not a statement floating at module level.
    expect(SNIPPETS.ssrUser).toMatch(/export function \w+\(request: Request\): string \{\n\s+const user: GatewayUser \| null = getUser\(request\);/);
    expect(SNIPPETS.protectAstro).toContain('import { getUser } from "@manyforge/auth/server"');
    expect(SNIPPETS.protectAstro).toContain("getUser(Astro.request)");
    for (const snippet of [SNIPPETS.ssrUser, SNIPPETS.protectServer]) expect(snippet).not.toMatch(/^(const user|if \(!user\)|return)/m); // nothing at module level but imports and declarations
    for (const snippet of [SNIPPETS.ssrUser, SNIPPETS.protectAstro, SNIPPETS.protectServer]) {
      expect(snippet).not.toMatch(/await getUser|Buffer|base64|JSON\.parse|headers\.get|currentUser/);
    }
    for (const field of ["userId", "email", "name", "emailVerified", "sessionId", "expiresAt"]) expect(SNIPPETS.ssrUser).toContain(field);
  });

  it("the protected server route is a complete Elysia .get handler, as in docs/auth.md", () => {
    expect(SNIPPETS.protectServer).toBe(`// Uma rota do Elysia: o handler recebe o Request do pedido
import { Elysia } from "elysia";
import { getUser } from "@manyforge/auth/server";

new Elysia().get("/conta", ({ request }) => {
  const user = getUser(request);
  if (!user) return new Response(null, { status: 302, headers: { location: "/login" } });
  return \`Logado como \${user.email}\`;
});`);
  });

  it("installs from npm, never from the ManyForge workspace", () => {
    expect(SNIPPETS.install).toBe("npm install @manyforge/auth");
    for (const snippet of Object.values(SNIPPETS)) expect(snippet).not.toContain("workspace:");
  });

  it("the browser snippets use the @manyforge/auth API and never a base URL or key", () => {
    expect(SNIPPETS.client).toContain('import { createAuth } from "@manyforge/auth"');
    expect(SNIPPETS.client).toContain("createAuth()");
    expect(SNIPPETS.social).toContain('auth.signInWith("github", { callbackURL: "/conta" })');
    expect(SNIPPETS.signOut).toContain("auth.signOut()");
    for (const snippet of Object.values(SNIPPETS)) expect(snippet).not.toMatch(/baseURL|clientSecret|BETTER_AUTH/);
  });

  it("provider consoles are https links on the providers' own domains", () => {
    expect(new URL(PROVIDER_SETUP.google.console).hostname).toBe("console.cloud.google.com");
    expect(new URL(PROVIDER_SETUP.github.console).hostname).toBe("github.com");
  });
});

describe("database guide", () => {
  it("keeps the pool one below the role's connection limit", () => {
    expect(poolSize(5)).toBe(4);
    expect(poolSize(null)).toBe(4);
    expect(poolSize(1)).toBe(1);
    expect(databaseSnippet(5)).toContain("process.env.DATABASE_URL");
    expect(databaseSnippet(5)).toContain("max: 4");
  });
});
