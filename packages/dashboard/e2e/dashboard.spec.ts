/**
 * The operator dashboard end to end, in Chromium, against a real ManyForge server (e2e/global-setup.ts): the whole agent-sales flow an
 * operator does by hand. Every test fails on a Content-Security-Policy violation or an uncaught page error, because the server's CSP
 * lets nothing inline run and the build must live with that.
 */
import { expect, type Page, test as base } from "@playwright/test";
import { OPERATOR_PASSWORD } from "./global-setup";

const test = base.extend<{ violations: string[] }>({
  violations: [
    async ({ page }, use) => {
      const seen: string[] = [];
      // Reported by the browser itself, from the document's own event, whatever the page does with it.
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
          console.error(`CSPVIOLATION ${event.violatedDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}`);
        });
      });
      page.on("console", (message) => {
        const text = message.text();
        if (text.startsWith("CSPVIOLATION") || /Content[- ]Security[- ]Policy/i.test(text)) seen.push(text);
      });
      page.on("pageerror", (error) => seen.push(`pageerror: ${error.message}`));
      await use(seen);
      expect(seen, "CSP violations and page errors").toEqual([]);
    },
    { auto: true },
  ],
});

const SITE_A = [
  { name: "index.html", mimeType: "text/html", buffer: Buffer.from("<!doctype html><title>A</title><h1>Versão A</h1>") },
  { name: "about.html", mimeType: "text/html", buffer: Buffer.from("<!doctype html><title>Sobre</title><p>sobre</p>") },
];
const SITE_B = [{ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<!doctype html><title>B</title><h1>Versão B</h1>") }];

let projectId = "";
let digestA = "";
let digestB = "";

/** A same-origin `fetch` made by the page itself (the browser, with its host mapping and cookies), not by Playwright's own HTTP client. */
async function pageFetch(page: Page, path: string, headers: Record<string, string> = {}): Promise<{ status: number; contentType: string }> {
  return page.evaluate(
    async ([target, extra]) => {
      const response = await fetch(target as string, { headers: extra as Record<string, string>, credentials: "same-origin" });
      return { status: response.status, contentType: response.headers.get("content-type") ?? "" };
    },
    [path, headers] as const,
  );
}

async function login(page: Page, password = OPERATOR_PASSWORD): Promise<void> {
  await page.getByLabel("Senha").fill(password);
  await page.getByRole("button", { name: "Entrar" }).click();
}

async function uploadFiles(page: Page, files: typeof SITE_A): Promise<string> {
  await page.locator('input[type="file"][multiple]').setInputFiles(files);
  await page.getByRole("button", { name: "Enviar artefato" }).click();
  await expect(page.getByText(/Artefato (novo|já existente)/)).toBeVisible();
  // The result box of the uploader (not the live digest shown higher up the page).
  const uploader = page.locator("section").filter({ has: page.getByRole("heading", { name: "Enviar artefato" }) });
  const digest = await uploader.locator("code", { hasText: /^[0-9a-f]{64}$/ }).first().innerText();
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  return digest;
}

test.describe.configure({ mode: "serial" });

test("the dashboard is served with its security headers and an absent session lands on the login", async ({ page }) => {
  const response = await page.goto("/dashboard");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/dashboard\/login\?redirect=/); // /dashboard -> /dashboard/ -> the router sends a signed-out visitor to /login
  const headers = response?.headers() ?? {};
  expect(headers["content-security-policy"]).toContain("script-src 'self'");
  expect(headers["content-security-policy"]).not.toContain("unsafe-inline");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  await expect(page.getByRole("heading", { name: "Entrar no painel" })).toBeVisible();

  // A deep link of the single-page app opens the same way (served index.html), and a protected one remembers where it was going.
  await page.goto("/dashboard/projetos");
  await expect(page).toHaveURL(/\/dashboard\/login\?redirect=\/projetos$/);
  // The API is not the app: an unknown path under /dashboard/api is a 404 JSON, never index.html.
  const api = await pageFetch(page, "/dashboard/api/unknown");
  expect(api.status).toBe(404);
  expect(api.contentType).toContain("application/json");
});

test("a wrong password is refused, the right one signs in and returns to where the visitor was going", async ({ page }) => {
  await page.goto("/dashboard/projetos");
  await login(page, "not the password at all");
  await expect(page.getByRole("alert")).toContainText("Senha incorreta.");
  await expect(page).toHaveURL(/\/dashboard\/login/);
  await login(page);
  await expect(page).toHaveURL(/\/dashboard\/projetos$/);
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible();
  // The cookie is the __Host- one (Secure, HttpOnly) and is never readable by the page.
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === "__Host-mf_dash");
  expect(session?.secure).toBe(true);
  expect(session?.httpOnly).toBe(true);
  expect(await page.evaluate(() => document.cookie)).not.toContain("mf_dash");
});

test("a tab left open across a deploy reloads once to the new build instead of failing on a missing chunk", async ({ page }) => {
  await page.goto("/dashboard/login");
  await login(page);
  await expect(page.getByRole("heading", { name: "Visão geral" }).or(page.getByRole("heading", { name: "Projetos" }))).toBeVisible();
  // The previous build's chunk is gone: the first request for the projects view fails like a 404 after a deploy would.
  let failed = 0;
  await page.route(/\/dashboard\/assets\/ProjectsView-[^/]+\.js$/, async (route) => {
    if (failed++ === 0) await route.fulfill({ status: 404, body: "" });
    else await route.continue();
  });
  await page.getByRole("link", { name: "Projetos" }).first().click();
  await expect(page).toHaveURL(/\/dashboard\/projetos$/);
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible();
  expect(failed).toBeGreaterThanOrEqual(2);
});

test("create a project with a name, then upload, preview and publish a static artifact", async ({ page }) => {
  await page.goto("/dashboard/projetos");
  await login(page);
  await page.getByRole("button", { name: "Criar projeto" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Nome").fill("Loja E2E");
  await dialog.getByRole("button", { name: "Criar projeto" }).click();
  await expect(dialog.getByText("Projeto criado")).toBeVisible();
  projectId = (await dialog.locator("dd code").first().innerText()).trim();
  expect(projectId).not.toBe("");
  await dialog.getByRole("button", { name: "Abrir projeto" }).click();
  await expect(page.getByRole("heading", { name: "Loja E2E" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/dashboard/projetos/${projectId}/releases$`));

  digestA = await uploadFiles(page, SITE_A);
  await page.getByRole("button", { name: "Criar preview" }).click();
  await expect(page).toHaveURL(/\/previews(\?digest=.*)?$/); // the page opens its create dialog with the digest and may drop the query
  const create = page.getByRole("dialog");
  await expect(create.getByLabel("Digest")).toHaveValue(digestA);
  await create.getByRole("button", { name: "Criar preview" }).click();
  await expect(create.getByText("Preview criado")).toBeVisible();
  await create.getByRole("button", { name: "Concluir" }).click();

  await page.getByRole("button", { name: /^Mais ações de / }).click();
  await page.getByRole("menuitem", { name: "Publicar este digest" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByText("Primeira publicação")).toBeVisible();
  await confirm.getByRole("button", { name: "Publicar" }).click();

  await page.getByRole("link", { name: "Releases" }).click();
  await expect(page.getByText("#1, desde")).toBeVisible();
  await expect(page.locator("code", { hasText: digestA }).first()).toBeVisible();
});

test("upload a second artifact, publish it directly, and roll back to the first", async ({ page }) => {
  await page.goto(`/dashboard/projetos/${projectId}/releases`);
  await login(page);
  digestB = await uploadFiles(page, SITE_B);
  expect(digestB).not.toBe(digestA);
  await page.getByRole("button", { name: "Publicar direto" }).click();
  const publish = page.getByRole("alertdialog");
  await expect(publish.getByText("Publicação direta")).toBeVisible();
  await publish.getByRole("button", { name: "Publicar" }).click();
  await expect(page.getByText(/#\d+, desde/)).toBeVisible();
  const live = page.locator("section", { hasText: "Em produção" }).first();
  await expect(live.locator("code", { hasText: digestB })).toBeVisible();

  await page.getByRole("button", { name: "Reverter para esta" }).first().click();
  const rollback = page.getByRole("alertdialog");
  await expect(rollback.getByText("Reverter o site?")).toBeVisible();
  await rollback.getByRole("button", { name: "Reverter" }).click();
  await expect(live.locator("code", { hasText: digestA })).toBeVisible();
  await expect(page.getByRole("cell", { name: /reversão/ })).toBeVisible();
});

test("environment values need a secrets key, which a static-only server does not have: the tab says so", async ({ page }) => {
  await page.goto(`/dashboard/projetos/${projectId}/env`);
  await login(page);
  // MANYFORGE_SECRETS_KEY is accepted only in artifact-hosting mode (needs KVM), so on this server the API answers 503 env_unavailable.
  await expect(page.getByRole("alert").first()).toContainText("Variáveis de ambiente indisponíveis neste servidor.");
  await expect(page.getByRole("heading", { name: "Variáveis de ambiente" })).toBeVisible();
});

test("set the project name and group, and the list shows them", async ({ page }) => {
  await page.goto(`/dashboard/projetos/${projectId}/configuracoes`);
  await login(page);
  await page.getByLabel("Nome", { exact: true }).fill("Loja renomeada");
  await page.getByLabel("Grupo", { exact: true }).fill("clinica-e2e");
  await page.getByRole("button", { name: "Salvar alterações" }).click();
  await expect(page.getByRole("heading", { name: "Loja renomeada" })).toBeVisible();
  await expect(page.getByText("grupo clinica-e2e")).toBeVisible();

  await page.getByRole("link", { name: "Projetos" }).first().click();
  const row = page.getByRole("row", { name: /Loja renomeada/ });
  await expect(row).toContainText("clinica-e2e");
  await expect(row).toContainText(projectId);
});

test("deleting the project needs its id typed, then it is gone; sign out ends the session", async ({ page }) => {
  await page.goto(`/dashboard/projetos/${projectId}/configuracoes`);
  await login(page);
  await page.getByRole("button", { name: "Apagar projeto" }).click();
  const confirm = page.getByRole("alertdialog");
  const submit = confirm.getByRole("button", { name: "Apagar projeto" });
  await expect(submit).toBeDisabled();
  await confirm.getByLabel(/cole abaixo para confirmar/).fill(`${projectId}x`);
  await expect(submit).toBeDisabled();
  await confirm.getByLabel(/cole abaixo para confirmar/).fill(projectId);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page).toHaveURL(/\/dashboard\/projetos$/);
  await expect(page.getByText("Nenhum projeto ainda")).toBeVisible();

  await page.getByRole("button", { name: "Sair" }).click();
  await expect(page).toHaveURL(/\/dashboard\/login/);
  // The session is really gone on the server, not just forgotten by the page.
  expect((await pageFetch(page, "/v1/projects", { "x-manyforge-dashboard": "1" })).status).toBe(401);
  await page.goto("/dashboard/projetos");
  await expect(page).toHaveURL(/\/dashboard\/login\?redirect=/);
});

test("an expired or revoked session sends the next action back to the login", async ({ page }) => {
  await page.goto("/dashboard/projetos");
  await login(page);
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible();
  // Drop the cookie behind the page's back, as an expiry would, and then act.
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Criar projeto" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(/\/dashboard\/login/);
});
