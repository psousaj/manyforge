/**
 * The site address (slug) against the real server (docs/api.md "Site hosts"): chosen at creation, changed and cleared in
 * Configurações, refused when another project holds it or the platform reserves it, and shown as the canonical link with the
 * other addresses folded under it, in the project header and in the list. Fails on CSP violations and page errors.
 */
import { expect, type Page, test as base } from "@playwright/test";
import { sessionFile, signedIn, signInOnce } from "./session";

const test = base.extend<{ violations: string[] }>({
  violations: [
    async ({ page }, use) => {
      const seen: string[] = [];
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
          console.error(`CSPVIOLATION ${event.violatedDirective} ${event.blockedURI}`);
        });
      });
      page.on("console", (message) => {
        if (message.text().startsWith("CSPVIOLATION")) seen.push(message.text());
      });
      page.on("pageerror", (error) => seen.push(`pageerror: ${error.message}`));
      await use(seen);
      expect(seen, "CSP violations and page errors").toEqual([]);
    },
    { auto: true },
  ],
});

test.describe.configure({ mode: "serial" });

const SESSION = sessionFile("site-slug");
test.beforeAll(async ({ browser }, testInfo) => signInOnce(browser, testInfo, SESSION));
test.use({ storageState: SESSION });

type ProjectAnswer = { id: string; siteUrl: string; siteSlug: string | null; siteShortId: string; siteUrls: string[] };

let first: ProjectAnswer | null = null;
let otherId = "";

async function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  return page.evaluate(
    async ([m, p, b]) => {
      const response = await fetch(p as string, {
        method: m as string,
        credentials: "same-origin",
        headers: { "x-manyforge-dashboard": "1", ...(b === undefined ? {} : { "content-type": "application/json" }) },
        ...(b === undefined ? {} : { body: JSON.stringify(b) }),
      });
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
    },
    [method, path, body] as const,
  );
}

async function projectNow(page: Page, id: string): Promise<ProjectAnswer> {
  const list = await api<{ projects: ProjectAnswer[] }>(page, "GET", "/v1/projects");
  const found = list.body.projects.find((p) => p.id === id);
  expect(found, `project ${id} listed`).toBeTruthy();
  return found as ProjectAnswer;
}

const header = (page: Page) => page.locator("main header").first();
const display = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

test("create a project with an address typed in upper case: the dialog previews it folded, the server keeps it", async ({ page }) => {
  await page.goto("/dashboard/projetos");
  await signedIn(page);
  await page.getByRole("button", { name: "Criar projeto" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Nome").fill("Loja do Zé (slug)");
  const field = dialog.getByLabel("Endereço do site", { exact: true });
  await expect(field).toHaveAttribute("placeholder", "meu-judoca");
  await field.fill("Loja-Do-Ze");
  await expect(dialog.locator("#project-slug-preview")).toContainText("loja-do-ze.");
  // A client-side refusal needs no request.
  await field.fill("-loja");
  await field.blur();
  await expect(dialog.getByRole("alert")).toContainText("Sem hífen no começo ou no fim");
  await field.fill("Loja-Do-Ze");
  await dialog.getByRole("button", { name: "Criar projeto" }).click();
  await expect(dialog.getByRole("heading", { name: "Projeto criado" })).toBeVisible();
  const link = dialog.getByRole("link", { name: /^loja-do-ze\./ });
  await expect(link).toBeVisible();
  const id = (await dialog.locator("dd code").first().innerText()).trim();
  await dialog.getByRole("button", { name: "Abrir projeto" }).click();
  await expect(page).toHaveURL(new RegExp(`/projetos/${id}/releases$`));

  first = await projectNow(page, id);
  expect(first.siteSlug).toBe("loja-do-ze");
  expect(first.siteShortId).toMatch(/^s-[a-z0-9]{12}$/);
  expect(first.siteUrls[0]).toBe(first.siteUrl);

  // Header: the canonical address is the link; the others fold under "outros endereços".
  // Shown without the scheme; the link and the copy button carry the full URL.
  await expect(header(page).getByRole("link", { name: display(first.siteUrl), exact: true })).toHaveAttribute("href", first.siteUrl);
  await header(page).getByText(/outros endereços \(\d\)/).click();
  const others = header(page).getByRole("list", { name: "Outros endereços" }).getByRole("link");
  await expect(others).toHaveText(first.siteUrls.slice(1).map(display));
  for (const [i, url] of first.siteUrls.slice(1).entries()) await expect(others.nth(i)).toHaveAttribute("href", url);
  await expect(header(page).getByRole("button", { name: "Copiar endereço do site" })).toBeVisible();
});

test("change the address in Configurações: the warning is shown, the header and the API follow", async ({ page }) => {
  const project = first as ProjectAnswer;
  await page.goto(`/dashboard/projetos/${project.id}/configuracoes`);
  await signedIn(page);
  const field = page.getByLabel("Endereço do site", { exact: true });
  await expect(field).toHaveValue("loja-do-ze");
  await expect(page.locator("#settings-slug-warning")).toContainText("URL de retorno do Auth");
  await field.fill("loja-nova");
  await expect(page.locator("#settings-slug-preview")).toContainText(`loja-nova.${new URL(project.siteUrl).hostname.split(".").slice(1).join(".")}`);
  await page.getByRole("button", { name: "Salvar alterações" }).click();
  await expect(page.getByText("Projeto atualizado")).toBeVisible();
  await expect(header(page).getByRole("link", { name: /^loja-nova\./ })).toBeVisible();
  const now = await projectNow(page, project.id);
  expect(now.siteSlug).toBe("loja-nova");
  expect(now.siteShortId).toBe(project.siteShortId);
  await expect(field).toHaveValue("loja-nova");
});

test("an address another project holds, or a reserved one, is refused on the field and nothing changes", async ({ page }) => {
  const project = first as ProjectAnswer;
  await page.goto(`/dashboard/projetos/${project.id}/configuracoes`);
  await signedIn(page);
  const other = await api<ProjectAnswer>(page, "POST", "/v1/projects", { name: "Outro (slug)", slug: "ocupado" });
  expect(other.status).toBe(201);
  otherId = other.body.id;

  const field = page.getByLabel("Endereço do site", { exact: true });
  await field.fill("Ocupado");
  await page.getByRole("button", { name: "Salvar alterações" }).click();
  await expect(page.locator("#settings-slug-error")).toHaveText("Esse endereço já está em uso por outro projeto");
  await expect(field).toHaveAttribute("aria-invalid", "true");

  await field.fill("www");
  await page.getByRole("button", { name: "Salvar alterações" }).click();
  await expect(page.locator("#settings-slug-error")).toHaveText("Esse endereço é reservado");

  expect((await projectNow(page, project.id)).siteSlug).toBe("loja-nova");
  await expect(header(page).getByRole("link", { name: /^loja-nova\./ })).toBeVisible();
});

test("clear the address: the site falls back to its short id", async ({ page }) => {
  const project = first as ProjectAnswer;
  await page.goto(`/dashboard/projetos/${project.id}/configuracoes`);
  await signedIn(page);
  await expect(page.getByLabel("Endereço do site", { exact: true })).toHaveValue("loja-nova");
  await page.getByRole("button", { name: "Limpar endereço do site" }).click();
  await expect(page.getByLabel("Endereço do site", { exact: true })).toHaveValue("");
  await expect(page.locator("#settings-slug-preview")).toContainText(project.siteShortId);
  await page.getByRole("button", { name: "Salvar alterações" }).click();
  await expect(page.getByText("Projeto atualizado")).toBeVisible();
  const now = await projectNow(page, project.id);
  expect(now.siteSlug).toBeNull();
  expect(now.siteUrl).toContain(`//${project.siteShortId}.`);
  await expect(header(page).getByRole("link", { name: display(now.siteUrl), exact: true })).toHaveAttribute("href", now.siteUrl);
  first = now;
});

test("the list shows each project's address and finds a project by it", async ({ page }) => {
  await page.goto("/dashboard/projetos");
  await signedIn(page);
  const row = page.getByRole("row", { name: /Outro \(slug\)/ });
  await expect(row.getByRole("link", { name: /^ocupado\./ })).toBeVisible();
  await row.getByRole("button", { name: /^\+2 endereços de / }).click();
  await expect(page.getByRole("dialog").getByRole("list", { name: /Outros endereços/ }).getByRole("link")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await page.getByRole("searchbox", { name: "Buscar projetos" }).fill("ocupado");
  await expect(page.getByRole("row")).toHaveCount(2); // header + the one project
});

test("on a phone the field, its clear button and the addresses fit", async ({ page }) => {
  const project = first as ProjectAnswer;
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/dashboard/projetos/${project.id}/configuracoes`);
  await signedIn(page);
  await page.getByLabel("Endereço do site", { exact: true }).fill("um-endereco-bem-comprido-de-quarenta-car");
  const clear = page.getByRole("button", { name: "Limpar endereço do site" });
  await clear.scrollIntoViewIfNeeded();
  const box = await clear.boundingBox();
  expect(box && box.x + box.width <= 360 && box.height >= 44 && box.width >= 44, "clear button on screen and touch-sized").toBe(true);
  await header(page).getByText(/outros endereços/).click();
  const widths = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  expect(widths.document).toBeLessThanOrEqual(widths.viewport);
  const summary = await header(page).locator("summary").boundingBox();
  expect(summary && summary.height >= 44, "the disclosure is touch-sized").toBe(true);

  await page.goto("/dashboard/projetos");
  const card = page.getByRole("list", { name: "Projetos" }).getByRole("listitem").filter({ hasText: "Outro (slug)" });
  // The address sits above the card's stretched link: tapping it opens the disclosure, not the project.
  await card.getByText(/outros endereços/).click();
  await expect(page).toHaveURL(/\/projetos$/);
  await expect(card.getByRole("list", { name: /Outros endereços/ }).getByRole("link")).toHaveCount(2);
  const after = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  expect(after.document).toBeLessThanOrEqual(after.viewport);
});

test("cleanup: delete both projects", async ({ page }) => {
  await page.goto("/dashboard/");
  await signedIn(page);
  for (const id of [first?.id, otherId]) if (id) expect((await api(page, "DELETE", `/v1/projects/${id}`, { confirm: id })).status).toBe(204);
});
