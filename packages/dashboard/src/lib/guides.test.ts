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

  it("the SSR snippet reads the two gateway headers and decodes base64url JSON", () => {
    expect(SSR_STATE_HEADER).toBe("x-manyforge-auth-state");
    expect(SSR_USER_HEADER).toBe("x-manyforge-auth-user");
    expect(SNIPPETS.ssrUser).toContain('headers.get("x-manyforge-auth-state") !== "authenticated"');
    expect(SNIPPETS.ssrUser).toContain('Buffer.from(raw, "base64url")');
    for (const field of ["userId", "email", "name", "emailVerified", "sessionId", "expiresAt"]) expect(SNIPPETS.ssrUser).toContain(`${field}:`);
  });

  it("the browser snippets use the @manyforge/auth API and never a base URL or key", () => {
    expect(SNIPPETS.client).toContain('import { createAuth } from "@manyforge/auth"');
    expect(SNIPPETS.client).toContain("createAuth()");
    expect(SNIPPETS.install).toContain('"@manyforge/auth": "workspace:*"');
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
