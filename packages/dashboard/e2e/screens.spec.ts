/**
 * Screenshots of every screen and project tab at two phone sizes and a desktop, for a human to look at. Runs only when
 * `E2E_SCREENSHOTS` names an output directory (absolute path); it asserts nothing about the layout (mobile.spec.ts does), so it can
 * also photograph an older build for a before/after comparison. The data is made through the page's own same-origin API calls and
 * the uploader, which every build has.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { routeFixtures } from "./fixtures";
import { OPERATOR_PASSWORD } from "./global-setup";

const OUT = process.env.E2E_SCREENSHOTS ?? "";
const VIEWPORTS = [
  { name: "390", width: 390, height: 844 },
  { name: "360", width: 360, height: 740 },
  { name: "desktop", width: 1280, height: 800 },
] as const;
const TABS = ["releases", "previews", "logs", "env", "dominios", "banco", "auth", "configuracoes"] as const;

test.skip(!OUT, "set E2E_SCREENSHOTS to an output directory to take the screenshots");
test.describe.configure({ mode: "serial" });

async function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ([m, p, b]) => {
      const response = await fetch(p as string, {
        method: m as string,
        credentials: "same-origin",
        headers: { "x-manyforge-dashboard": "1", ...(b === undefined ? {} : { "content-type": "application/json" }) },
        ...(b === undefined ? {} : { body: JSON.stringify(b) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${m} ${p}: ${response.status} ${text}`);
      return (text ? JSON.parse(text) : null) as T;
    },
    [method, path, body] as const,
  );
}

async function upload(page: Page, html: string): Promise<string> {
  await page.locator('input[type="file"][multiple]').setInputFiles([{ name: "index.html", mimeType: "text/html", buffer: Buffer.from(html) }]);
  await page.getByRole("button", { name: "Enviar artefato" }).click();
  const digest = page.locator("code", { hasText: /^[0-9a-f]{64}$/ }).last();
  await expect(digest).toBeVisible();
  return (await digest.innerText()).trim();
}

let projectId = "";

test("seed a project with releases and previews", async ({ page }) => {
  await page.goto("/dashboard/login");
  await page.getByLabel("Senha").fill(OPERATOR_PASSWORD);
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page).not.toHaveURL(/\/login/);
  const created = await api<{ id: string }>(page, "POST", "/v1/projects", { name: "Clínica Odontológica Sorriso Perfeito, Unidade Centro", group: "clinica-sorriso" });
  projectId = created.id;
  await api(page, "POST", "/v1/projects", { name: "Loja do Zé" });
  await page.goto(`/dashboard/projetos/${projectId}/releases`);
  const a = await upload(page, "<!doctype html><title>A</title><h1>A</h1>");
  const b = await upload(page, "<!doctype html><title>B</title><h1>B</h1>");
  await api(page, "POST", `/v1/projects/${projectId}/previews`, { digest: a, ttlSeconds: 86400, slug: "sorriso-perfeito-centro-aprovacao" });
  await api(page, "POST", `/v1/projects/${projectId}/publish`, { digest: a, expectedCurrentDigest: null });
  await api(page, "POST", `/v1/projects/${projectId}/previews`, { digest: b, ttlSeconds: 3600 });
  await api(page, "POST", `/v1/projects/${projectId}/publish`, { digest: b, expectedCurrentDigest: a });
});

for (const viewport of VIEWPORTS) {
  test(`screens at ${viewport.name}`, async ({ page }) => {
    const dir = join(OUT, viewport.name);
    mkdirSync(dir, { recursive: true });
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/dashboard/login");
    await page.screenshot({ path: join(dir, "00-login.png"), fullPage: true });
    await page.getByLabel("Senha").fill(OPERATOR_PASSWORD);
    await page.getByRole("button", { name: "Entrar" }).click();
    await expect(page).not.toHaveURL(/\/login/);

    const shoot = async (name: string, path: string) => {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      // Failed queries are retried with a backoff: wait until every loading skeleton settled.
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 });
      await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
      // Long pages on a phone: also the screens a person scrolls through, at real size.
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      if (viewport.name !== "desktop" && (name.endsWith("auth") || name.endsWith("banco") || name.endsWith("env"))) {
        for (let y = 0, part = 1; y < height; y += viewport.height - 80, part++) {
          await page.evaluate((top) => window.scrollTo(0, top), y);
          await page.screenshot({ path: join(dir, `${name}-part${part}.png`) });
        }
      }
    };
    await shoot("01-overview", "/dashboard/");
    await shoot("02-projects", "/dashboard/projetos");
    for (const [index, tab] of TABS.entries()) await shoot(`1${index}-project-${tab}`, `/dashboard/projetos/${projectId}/${tab}`);

    // Overlays: the phone menu (when the build has one), a form dialog and a confirmation.
    await page.goto("/dashboard/projetos");
    const menu = page.getByRole("button", { name: "Abrir menu" });
    if (await menu.isVisible()) {
      await menu.click();
      await expect(page.getByRole("dialog").getByRole("link", { name: "Projetos" })).toBeVisible();
      await page.screenshot({ path: join(dir, "20-menu.png"), animations: "disabled" });
      await page.keyboard.press("Escape");
    }
    await page.getByRole("button", { name: "Criar projeto" }).first().click();
    await page.screenshot({ path: join(dir, "21-dialog-create-project.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await page.goto(`/dashboard/projetos/${projectId}/configuracoes`);
    await page.getByRole("button", { name: "Apagar projeto" }).click();
    await page.screenshot({ path: join(dir, "22-confirm-delete.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
  });
}

/**
 * States the static test server cannot produce (env values, Auth enabled with providers, custom domains, a database), photographed
 * with FIXTURE responses for those four GET routes only. Screenshot-only: nothing here is evidence about the server.
 */
for (const viewport of [VIEWPORTS[1], VIEWPORTS[2]]) {
  test(`fixture states at ${viewport.name}`, async ({ page }) => {
    const dir = join(OUT, viewport.name);
    mkdirSync(dir, { recursive: true });
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await routeFixtures(page);
    await page.goto("/dashboard/login");
    await page.getByLabel("Senha").fill(OPERATOR_PASSWORD);
    await page.getByRole("button", { name: "Entrar" }).click();
    await expect(page).not.toHaveURL(/\/login/);

    await page.goto(`/dashboard/projetos/${projectId}/env`);
    const production = page.getByRole("region", { name: "Produção" });
    await production.getByRole("button", { name: /Editar PUBLIC_SITE_URL/ }).click();
    await production.getByRole("checkbox", { name: "Selecionar SENTRY_DSN" }).check();
    await page.screenshot({ path: join(dir, "30-fixture-env.png"), fullPage: true, animations: "disabled" });
    await page.goto(`/dashboard/projetos/${projectId}/auth`);
    await page.getByRole("checkbox", { name: "Selecionar Google" }).check();
    await page.screenshot({ path: join(dir, "31-fixture-auth.png"), fullPage: true, animations: "disabled" });
    await page.goto(`/dashboard/projetos/${projectId}/dominios`);
    await page.getByText("Selecionar todos").click();
    await page.screenshot({ path: join(dir, "32-fixture-domains.png"), fullPage: true, animations: "disabled" });
    await page.goto(`/dashboard/projetos/${projectId}/banco`);
    await page.screenshot({ path: join(dir, "33-fixture-database.png"), fullPage: true, animations: "disabled" });
  });
}
