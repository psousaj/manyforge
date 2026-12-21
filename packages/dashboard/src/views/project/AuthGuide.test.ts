import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { AuthConfig } from "@/api/schemas";
import AuthGuide from "./AuthGuide.vue";

const site = "https://loja.forge-sites.example";
const ready: AuthConfig = {
  enabled: true,
  state: "ready",
  emailPassword: { enabled: true },
  providers: [],
  authUrl: `${site}/api/auth`,
  callbackUrls: { google: `${site}/api/auth/callback/google`, github: `${site}/api/auth/callback/github` },
};

function code(wrapper: ReturnType<typeof mount>, label: string): string {
  return wrapper.get(`pre[aria-label="${label}"]`).text();
}

describe("AuthGuide", () => {
  it("installs with npm and no longer sends anyone to the ManyForge workspace", () => {
    const wrapper = mount(AuthGuide, { props: { config: ready } });
    expect(code(wrapper, "instalar o pacote")).toBe("npm install @manyforge/auth");
    expect(wrapper.text()).not.toMatch(/workspace|Ainda não está publicado|não há forma de instalação/);
  });

  it("the server steps use getUser from @manyforge/auth/server, with no hand-decoded header", () => {
    const wrapper = mount(AuthGuide, { props: { config: ready } });
    expect(code(wrapper, "usuário no servidor")).toContain('import { getUser, type GatewayUser } from "@manyforge/auth/server"');
    expect(code(wrapper, "página protegida no Astro")).toContain("getUser(Astro.request)");
    const elysia = code(wrapper, "rota protegida no Elysia");
    expect(elysia).toContain('import { Elysia } from "elysia"');
    expect(elysia).toContain('new Elysia().get("/conta", ({ request }) => {');
    expect(elysia).toContain("const user = getUser(request);");
    expect(elysia).toContain('if (!user) return new Response(null, { status: 302, headers: { location: "/login" } });');
    expect(elysia).toContain("return `Logado como ${user.email}`;");
    expect(wrapper.text()).not.toMatch(/Buffer|base64url/);
  });

  it("says the result is trustworthy only behind the ManyForge gateway", () => {
    const wrapper = mount(AuthGuide, { props: { config: ready } });
    const trust = wrapper.get("#auth-guide-trust").text();
    expect(trust).toContain("atrás da ManyForge");
    expect(trust).toContain("x-manyforge-auth-state");
    expect(trust).toContain("não são assinados");
    expect(trust).toMatch(/fora dela/i);
  });
});
