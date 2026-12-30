/**
 * The Projetos list against the real server: sorting by the column headers, the filters, their form in the URL (reload, back,
 * unknown values), the bulk selection never reaching rows a filter hides, and the layout at the widths where columns used to be
 * pushed off. Fails on CSP violations and page errors.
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

const SESSION = sessionFile("projects-list");
test.beforeAll(async ({ browser }, testInfo) => signInOnce(browser, testInfo, SESSION));
test.use({ storageState: SESSION });

/** Created in this order, so the default (newest first) is the reverse. */
const PROJECTS = [
  { name: "banana", group: "frutas" },
  { name: "Água", group: "bebidas" },
  { name: "Clínica Odontológica Sorriso Perfeito, Unidade Centro", group: "clinica-sorriso-perfeito-unidade-centro" },
  { name: "Abacate", group: "frutas" },
  {},
] as const;
const [BANANA, AGUA, CLINICA, ABACATE] = PROJECTS.map((p) => ("name" in p ? p.name : "")) as [string, string, string, string, string];
const UNNAMED = "Sem nome";
const ids: string[] = [];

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

const names = (page: Page) => page.getByRole("table").locator('tbody a[href*="/dashboard/projetos/"]');
const header = (page: Page, name: string) => page.getByRole("columnheader", { name });
const sortBy = (page: Page, name: string) => header(page, name).getByRole("button").click();

async function choose(page: Page, control: string, option: string): Promise<void> {
  await page.getByRole("combobox", { name: control }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("seed: five projects, one published", async ({ page }) => {
  await page.goto("/dashboard/");
  await signedIn(page);
  for (const project of PROJECTS) {
    const created = await api<{ id: string }>(page, "POST", "/v1/projects", project);
    expect(created.status).toBe(201);
    ids.push(created.body.id);
  }
  await page.goto(`/dashboard/projetos/${ids[0]}/releases`);
  await page.locator('input[type="file"][multiple]').setInputFiles([{ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<!doctype html><title>A</title>") }]);
  await page.getByRole("button", { name: "Enviar artefato" }).click();
  const digest = (await page.locator("code", { hasText: /^[0-9a-f]{64}$/ }).last().innerText()).trim();
  expect((await api(page, "POST", `/v1/projects/${ids[0]}/previews`, { digest, ttlSeconds: 3600 })).status).toBe(201);
  expect((await api(page, "POST", `/v1/projects/${ids[0]}/publish`, { digest, expectedCurrentDigest: null })).status).toBe(200);
});

test("sorting and filters combine, live in the URL, and survive a reload and the back button", async ({ page }) => {
  await page.goto("/dashboard/projetos");
  await signedIn(page);
  await expect(names(page)).toHaveText([UNNAMED, ABACATE, CLINICA, AGUA, BANANA]);
  await expect(header(page, "Criado em")).toHaveAttribute("aria-sort", "descending");
  await expect(page.getByText("5 projetos", { exact: true })).toBeVisible();

  // By keyboard: names in pt-BR order, the unnamed project last in both directions.
  await header(page, "Nome").getByRole("button").focus();
  await page.keyboard.press("Enter");
  await expect(names(page)).toHaveText([ABACATE, AGUA, BANANA, CLINICA, UNNAMED]);
  await expect(header(page, "Nome")).toHaveAttribute("aria-sort", "ascending");
  await expect(header(page, "Criado em")).not.toHaveAttribute("aria-sort");
  await page.keyboard.press("Space");
  await expect(names(page)).toHaveText([CLINICA, BANANA, AGUA, ABACATE, UNNAMED]);
  await expect(page).toHaveURL(/\?ordem=-nome$/);

  await sortBy(page, "No ar");
  await expect(names(page)).toHaveText([BANANA, UNNAMED, ABACATE, CLINICA, AGUA]);
  await sortBy(page, "Grupo");
  await expect(names(page)).toHaveText([AGUA, CLINICA, ABACATE, BANANA, UNNAMED]);

  await choose(page, "Grupo", "frutas");
  await expect(names(page)).toHaveText([ABACATE, BANANA]);
  await expect(page.getByText("2 de 5 projetos")).toBeVisible();
  await choose(page, "Situação", "Nada publicado");
  await expect(names(page)).toHaveText([ABACATE]);
  await page.getByRole("searchbox", { name: "Buscar projetos" }).fill("aba");
  await expect(page).toHaveURL(/\?q=aba&situacao=nada-publicado&grupo=frutas&ordem=grupo$/);

  await page.reload();
  await expect(names(page)).toHaveText([ABACATE]);
  await expect(page.getByRole("searchbox", { name: "Buscar projetos" })).toHaveValue("aba");
  await expect(header(page, "Grupo")).toHaveAttribute("aria-sort", "ascending");
  await names(page).first().click();
  await expect(page).toHaveURL(new RegExp(`/projetos/${ids[3]}/releases$`));
  await page.goBack();
  await expect(names(page)).toHaveText([ABACATE]);
  await expect(page).toHaveURL(/\?q=aba&situacao=nada-publicado&grupo=frutas&ordem=grupo$/);

  // Nothing matches: said as such, with the way out; the sorting stays.
  await page.getByRole("searchbox", { name: "Buscar projetos" }).fill("não existe");
  await expect(page.getByText("Nenhum projeto encontrado")).toBeVisible();
  await expect(page.getByText("Nenhum projeto ainda")).toBeHidden();
  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await expect(names(page)).toHaveText([AGUA, CLINICA, ABACATE, BANANA, UNNAMED]);
  await expect(page).toHaveURL(/\/projetos\?ordem=grupo$/);
  await expect(page.getByRole("button", { name: "Limpar filtros" })).toBeHidden();

  await choose(page, "Grupo", "Sem grupo");
  await expect(names(page)).toHaveText([UNNAMED]);
  // The menu's own link is the plain list again.
  await page.getByRole("link", { name: "Projetos" }).first().click();
  await expect(names(page)).toHaveText([UNNAMED, ABACATE, CLINICA, AGUA, BANANA]);

  await page.goto("/dashboard/projetos?ordem=preco&situacao=x&grupo=nao-existe&outro=1");
  await expect(names(page)).toHaveText([UNNAMED, ABACATE, CLINICA, AGUA, BANANA]);
  await expect(page.getByRole("button", { name: "Limpar filtros" })).toBeHidden();
});

test("the header checkbox selects the listed rows only, and a filter drops what it hides from the selection", async ({ page }) => {
  await page.goto("/dashboard/projetos?grupo=frutas");
  await signedIn(page);
  const bar = page.getByRole("region", { name: "Ações em lote" });
  const all = page.getByRole("columnheader").getByRole("checkbox", { name: "Selecionar todos os projetos visíveis" });
  await all.click();
  await expect(bar).toContainText("2 selecionados");
  await choose(page, "Situação", "No ar");
  await expect(names(page)).toHaveText([BANANA]);
  await expect(bar).toContainText("1 selecionado");
  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await expect(names(page)).toHaveCount(5);
  await expect(bar).toContainText("1 selecionado");
  await expect(all).toHaveAttribute("aria-checked", "mixed");

  // What the action sends is what is selected on screen.
  await bar.getByRole("button", { name: "Definir grupo" }).click();
  await page.getByRole("dialog").getByLabel("Grupo").fill("feira");
  const sent = page.waitForRequest((request) => request.method() === "POST" && /\/batch$/.test(request.url()));
  await page.getByRole("dialog").getByRole("button", { name: "Definir grupo" }).click();
  expect((await sent).postData()).toContain(ids[0]);
  expect((await sent).postData()).not.toContain(ids[3]);
  await expect(page.getByRole("row", { name: /banana/ })).toContainText("feira");
  await expect(page.getByRole("row", { name: /Abacate/ })).toContainText("frutas");
});

test("every column fits without sideways scroll, and the id is copied whole", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const width of [900, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/dashboard/projetos");
    await expect(names(page)).toHaveCount(5);
    const box = await page.locator('[data-slot="table-container"]').evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
    expect(box.scroll, `table at ${width}`).toBeLessThanOrEqual(box.client);
    for (const name of ["Nome", "Site", "Grupo", "No ar", "Criado em"]) await expect(header(page, name), `${name} at ${width}`).toBeInViewport({ ratio: 1 });
  }
  await page.getByRole("button", { name: "Copiar id de Abacate" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ids[3]);
});

test("a phone has the same filters and its own sort control, and nothing scrolls sideways at 320", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/dashboard/projetos");
  await signedIn(page);
  await expect(page.getByRole("table")).toBeHidden();
  const cards = page.getByRole("list", { name: "Projetos" }).locator('a[href*="/dashboard/projetos/"]');
  await choose(page, "Ordenar projetos", "Nome A–Z");
  await expect(cards).toHaveText([ABACATE, AGUA, BANANA, CLINICA, UNNAMED]);
  await expect(page).toHaveURL(/\?ordem=nome$/);
  await choose(page, "Situação", "Nada publicado");
  await expect(cards).toHaveText([ABACATE, AGUA, CLINICA, UNNAMED]);
  const widths = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  expect(widths.document).toBeLessThanOrEqual(widths.viewport);
});

test("cleanup: delete the projects", async ({ page }) => {
  await page.goto("/dashboard/");
  await signedIn(page);
  for (const id of ids) expect((await api(page, "DELETE", `/v1/projects/${id}`, { confirm: id })).status).toBe(204);
});
