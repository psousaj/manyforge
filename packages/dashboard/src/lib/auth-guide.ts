/**
 * The "Como usar no seu projeto" guide of the Auth tab: endpoints computed from the configuration the
 * API returns and the snippets to copy. Every fact here comes from docs/auth.md (routing, the browser
 * client `@manyforge/auth`, the SSR headers and their `@manyforge/auth/server` reader) and
 * packages/auth-client; nothing is configured in the customer's app (no base URL, key or client id).
 */

export const AUTH_BASE_PATH = "/api/auth";

/** The endpoints the docs name, relative to the site's own origin. */
export const AUTH_ENDPOINTS = [
  { method: "POST", path: "/sign-up/email", purpose: "cadastro com e-mail e senha" },
  { method: "POST", path: "/sign-in/email", purpose: "login com e-mail e senha" },
  { method: "GET", path: "/get-session", purpose: "sessão atual do navegador" },
  { method: "GET", path: "/mf/config", purpose: "o que está ativo: e-mail e senha, provedores" },
] as const;

/** `https://site/api/auth` + path, from the `authUrl` the API returns (no trailing slash doubling). */
export function endpointUrl(authUrl: string, path: string): string {
  return `${authUrl.replace(/\/+$/, "")}${path}`;
}

/** The site origin the auth instance answers on (the primary custom domain once one is active). */
export function siteOriginOf(authUrl: string): string | null {
  try {
    return new URL(authUrl).origin;
  } catch {
    return null;
  }
}

export const SSR_STATE_HEADER = "x-manyforge-auth-state";
export const SSR_USER_HEADER = "x-manyforge-auth-user";

export const SNIPPETS = {
  install: `npm install @manyforge/auth`,
  client: `import { createAuth } from "@manyforge/auth";

// Sem URL, chave ou client id: fala com /api/auth do próprio site.
// Crie uma vez e reutilize (cada instância tem o seu estado de sessão).
export const auth = createAuth();`,
  emailPassword: `// Cadastro (entra logado em seguida)
const { error } = await auth.signUp({ email, password, name });
// error?.code: "email_taken", "weak_password", "invalid_email", "rate_limited"...

// Login
const { error: failed } = await auth.signIn({ email, password });
// failed?.code === "invalid_credentials": e-mail ou senha errados`,
  social: `// Mostre o botão só se o provedor estiver ativo neste site
const { data: config } = await auth.getConfig();
if (config?.providers.includes("github")) {
  // Leva o navegador ao GitHub e volta para /conta
  await auth.signInWith("github", { callbackURL: "/conta" });
}`,
  browserSession: `const { data: session } = await auth.getSession(); // null: ninguém logado
console.log(session?.user.email);

// Avisa quando alguém entra ou sai (devolve a função que cancela)
const stop = auth.onSessionChange((session) => render(session));`,
  ssrUser: `// No servidor (Astro SSR ou Elysia), em qualquer código que tenha o Request do pedido.
// A ManyForge já resolveu a sessão antes de o pedido chegar ao app:
// getUser só lê o resultado (sem rede, sem await).
import { getUser, type GatewayUser } from "@manyforge/auth/server";

// GatewayUser: { userId, email, name, emailVerified, sessionId, expiresAt }
export function saudacao(request: Request): string {
  const user: GatewayUser | null = getUser(request); // null: ninguém logado
  return user ? \`Olá, \${user.name}\` : "Olá, visitante";
}`,
  protectAstro: `---
// src/pages/conta.astro (Astro SSR)
import { getUser } from "@manyforge/auth/server";

const user = getUser(Astro.request);
if (!user) return Astro.redirect("/login");
---
<h1>Olá, {user.name}</h1>`,
  protectServer: `// Uma rota do Elysia: o handler recebe o Request do pedido
import { Elysia } from "elysia";
import { getUser } from "@manyforge/auth/server";

new Elysia().get("/conta", ({ request }) => {
  const user = getUser(request);
  if (!user) return new Response(null, { status: 302, headers: { location: "/login" } });
  return \`Logado como \${user.email}\`;
});`,
  signOut: `await auth.signOut(); // encerra a sessão no navegador e no servidor`,
} as const;

/** Where each provider's OAuth app is created (the provider's own console; the page links there). */
export const PROVIDER_SETUP = {
  google: {
    name: "Google",
    console: "https://console.cloud.google.com/apis/credentials",
    steps: "No Google Cloud Console: APIs e serviços → Credenciais → Criar credenciais → ID do cliente OAuth → Aplicativo da Web. Cole a URL de retorno em “URIs de redirecionamento autorizados”.",
  },
  github: {
    name: "GitHub",
    console: "https://github.com/settings/developers",
    steps: "No GitHub: Settings → Developer settings → OAuth Apps → New OAuth App. Cole a URL de retorno em “Authorization callback URL”.",
  },
} as const;
