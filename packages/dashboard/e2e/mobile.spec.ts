/**
 * The dashboard on a phone, against the same real server as dashboard.spec.ts: at 360x740 and 390x844 no screen scrolls sideways,
 * the menu works, the current project tab is in view, touch targets are at least 44 px, and every row action of every list is on
 * screen and clickable (not pushed off by a table column or clipped). Then the bulk bar: select previews and delete them in one go.
 * Fails on CSP violations and page errors like the main spec.
 */
import { expect, type Locator, type Page, test as base } from "@playwright/test";
import { routeFixtures } from "./fixtures";
import { sessionFile, signedIn, signInOnce } from "./session";

const test = base.extend<{ violations: string[] }>({
  violations: [
    async ({ page }, use) => {
      const seen: string[] = [];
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

test.describe.configure({ mode: "serial" });

const SESSION = sessionFile("mobile");
test.beforeAll(async ({ browser }, testInfo) => signInOnce(browser, testInfo, SESSION));
test.use({ storageState: SESSION });

const TABS = [
  { path: "releases", label: "Releases" },
  { path: "previews", label: "Previews" },
  { path: "logs", label: "Logs" },
  { path: "env", label: "Env" },
  { path: "dominios", label: "Domínios" },
  { path: "banco", label: "Banco" },
  { path: "auth", label: "Auth" },
  { path: "configuracoes", label: "Configurações" },
] as const;

let projectId = "";
let digestA = "";
let digestB = "";

/** A same-origin API call made by the page (its cookie, the dashboard header). */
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
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return { status: response.status, body: parsed as T };
    },
    [method, path, body] as const,
  );
}

async function upload(page: Page, html: string): Promise<string> {
  await page.locator('input[type="file"][multiple]').setInputFiles([{ name: "index.html", mimeType: "text/html", buffer: Buffer.from(html) }]);
  await page.getByRole("button", { name: "Enviar artefato" }).click();
  await expect(page.getByText(/Artefato (novo|já existente)/)).toBeVisible();
  const uploader = page.locator("section").filter({ has: page.getByRole("heading", { name: "Enviar artefato" }) });
  return (await uploader.locator("code", { hasText: /^[0-9a-f]{64}$/ }).first().innerText()).trim();
}

/** Waits until loading skeletons are gone (failed queries retry with a backoff first). */
async function settled(page: Page): Promise<void> {
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 });
}

async function expectNoSidewaysScroll(page: Page, where: string): Promise<void> {
  const widths = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(widths.document, `${where}: the page is wider than the screen`).toBeLessThanOrEqual(widths.viewport);
  expect(widths.body, `${where}: the body is wider than the screen`).toBeLessThanOrEqual(widths.viewport);
}

/** Buttons and links that act as controls must be at least 44x44 on a phone (checkboxes and switches have larger invisible hit areas). */
async function expectTouchTargets(page: Page, where: string): Promise<void> {
  const small = await page.evaluate(() => {
    const out: string[] = [];
    const nodes = document.querySelectorAll<HTMLElement>('main button:not([role="checkbox"]):not([role="switch"]), main [role="combobox"], main nav a, header button');
    for (const node of nodes) {
      const box = node.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue; // not rendered (display: none)
      if (Math.round(box.height) < 44 || Math.round(box.width) < 44) out.push(`${node.tagName} "${(node.getAttribute("aria-label") ?? node.textContent ?? "").trim().slice(0, 40)}" ${Math.round(box.width)}x${Math.round(box.height)}`);
    }
    return out;
  });
  expect(small, `${where}: controls smaller than 44x44`).toEqual([]);
}

/** On screen after scrolling to it, inside the viewport horizontally, and the element itself receives a tap at its centre. */
async function expectReachable(page: Page, control: Locator, what: string): Promise<void> {
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  const viewport = page.viewportSize();
  expect(box, `${what}: not laid out`).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.x, `${what}: starts left of the screen`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${what}: ends right of the screen`).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box.y, `${what}: above the screen`).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, `${what}: below the screen`).toBeLessThanOrEqual(viewport.height + 0.5);
  const hit = await control.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (top !== null && (top === element || element.contains(top))) return true;
    return `${top?.tagName}.${(top?.getAttribute("class") ?? "").slice(0, 80)} at y=${Math.round(rect.top)} vh=${window.innerHeight}`;
  });
  expect(hit, `${what}: covered or clipped at its centre`).toBe(true);
}

test("seed: a project with two releases and three previews", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dashboard/");
  await signedIn(page);
  const created = await api<{ id: string }>(page, "POST", "/v1/projects", { name: "Clínica Odontológica Sorriso Perfeito, Unidade Centro (mobile)" });
  expect(created.status).toBe(201);
  projectId = created.body.id;
  await page.goto(`/dashboard/projetos/${projectId}/releases`);
  digestA = await upload(page, "<!doctype html><title>A</title><h1>A</h1>");
  digestB = await upload(page, "<!doctype html><title>B</title><h1>B</h1>");
  for (const [digest, slug] of [[digestA, "mobile-aprovacao-com-um-endereco-longo"], [digestB, null], [digestB, null]] as const) {
    const preview = await api(page, "POST", `/v1/projects/${projectId}/previews`, { digest, ttlSeconds: 86_400, ...(slug ? { slug } : {}) });
    expect(preview.status).toBe(201);
  }
  expect((await api(page, "POST", `/v1/projects/${projectId}/publish`, { digest: digestA, expectedCurrentDigest: null })).status).toBe(200);
  expect((await api(page, "POST", `/v1/projects/${projectId}/publish`, { digest: digestB, expectedCurrentDigest: digestA })).status).toBe(200);
});

for (const viewport of [
  { width: 360, height: 740 },
  { width: 390, height: 844 },
] as const) {
  test.describe(`at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test.describe("signed out", () => {
      test.use({ storageState: { cookies: [], origins: [] } });
      test("the login screen does not scroll sideways", async ({ page }) => {
        await page.goto("/dashboard/login");
        await expect(page.getByRole("button", { name: "Entrar" })).toBeVisible();
        await expectNoSidewaysScroll(page, "login");
      });
    });

    test("no screen scrolls sideways and controls are touch-sized", async ({ page }) => {
      for (const path of ["/dashboard/", "/dashboard/projetos"]) {
        await page.goto(path);
        await settled(page);
        await expectNoSidewaysScroll(page, path);
        await expectTouchTargets(page, path);
      }
      for (const tab of TABS) {
        await page.goto(`/dashboard/projetos/${projectId}/${tab.path}`);
        await settled(page);
        await expectNoSidewaysScroll(page, tab.path);
        await expectTouchTargets(page, tab.path);
        // The strip scrolls sideways; the current tab is brought into view.
        const current = page.getByRole("navigation", { name: "Seções do projeto" }).getByRole("link", { name: tab.label });
        await expect(current).toHaveAttribute("aria-current", "page");
        await expect(current).toBeInViewport({ ratio: 0.9 });
        const box = await current.boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= viewport.width, `${tab.label} tab inside the screen horizontally`).toBe(true);
      }
    });

    test("the menu drawer navigates and closes", async ({ page }) => {
      await page.goto(`/dashboard/projetos/${projectId}/releases`);
      await signedIn(page);
      // The desktop sidebar is not shown on a phone.
      await expect(page.getByRole("complementary")).toBeHidden();
      await page.getByRole("button", { name: "Abrir menu" }).click();
      const drawer = page.getByRole("dialog");
      await expect(drawer.getByRole("link", { name: "Visão geral" })).toBeVisible();
      await drawer.getByRole("link", { name: "Projetos" }).click();
      await expect(page).toHaveURL(/\/dashboard\/projetos$/);
      await expect(drawer).toBeHidden();
      await page.getByRole("button", { name: "Abrir menu" }).click();
      await expect(page.getByRole("dialog").getByRole("button", { name: "Sair" })).toBeVisible();
      await page.getByRole("button", { name: "Fechar menu" }).click();
      await expect(page.getByRole("dialog")).toBeHidden();
    });

    test("every row action of every list is on screen and clickable", async ({ page }) => {
      await page.goto("/dashboard/projetos");
      await signedIn(page);
      await settled(page);
      const projectCards = page.getByRole("list", { name: "Projetos" }).getByRole("listitem");
      expect(await projectCards.count()).toBeGreaterThan(0);
      for (const card of await projectCards.all()) {
        await expectReachable(page, card.locator('a[href*="/dashboard/projetos/"]'), "project card link");
        await expectReachable(page, card.getByRole("checkbox"), "project card checkbox");
        // The site address sits above the card's stretched link: its link, copy button and disclosure take their own taps.
        const site = card.getByRole("button", { name: /^Copiar endereço do site/ });
        if ((await site.count()) > 0) {
          await expectReachable(page, site, "project card site copy");
          await expectReachable(page, card.locator('a[target="_blank"]').first(), "project card site link");
          const more = card.locator("summary");
          if ((await more.count()) > 0) await expectReachable(page, more, "project card other addresses");
        }
      }

      await page.goto(`/dashboard/projetos/${projectId}/previews`);
      await settled(page);
      const previewCards = page.getByRole("list", { name: "Previews" }).getByRole("listitem");
      await expect(previewCards).toHaveCount(3);
      for (const card of await previewCards.all()) {
        await expectReachable(page, card.getByRole("checkbox"), "preview checkbox");
        await expectReachable(page, card.getByRole("button", { name: "Abrir" }), "preview Abrir");
        const more = card.getByRole("button", { name: /^Mais ações de / });
        await expectReachable(page, more, "preview actions menu");
      }
      // The menu of the last card opens with every action inside the screen.
      await previewCards.last().getByRole("button", { name: /^Mais ações de / }).click();
      const menu = page.getByRole("menu");
      for (const item of await menu.getByRole("menuitem").all()) await expectReachable(page, item, `menu item ${await item.innerText()}`);
      await page.keyboard.press("Escape");

      await page.goto(`/dashboard/projetos/${projectId}/releases`);
      await settled(page);
      const history = page.getByRole("list", { name: "Histórico de releases" }).getByRole("listitem");
      await expect(history).toHaveCount(2);
      await expectReachable(page, history.last().getByRole("button", { name: "Reverter para esta" }), "Reverter para esta");
      await expectReachable(page, history.first().getByRole("button", { name: "Copiar digest" }), "Copiar digest");
    });
  });
}

test("with data the static server cannot produce (fixture GETs), Env, Auth, Domínios and Banco still fit and keep their actions", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await routeFixtures(page);
  await page.goto(`/dashboard/projetos/${projectId}/env`);
  await signedIn(page);
  await settled(page);
  const production = page.getByRole("region", { name: "Produção" });
  await production.getByRole("button", { name: /Editar PUBLIC_SITE_URL/ }).click();
  await expect(production.getByRole("form", { name: "Editar PUBLIC_SITE_URL em Produção" })).toBeVisible();
  await production.getByRole("checkbox", { name: "Selecionar SENTRY_DSN" }).check();
  await expectNoSidewaysScroll(page, "env with values");
  await expectTouchTargets(page, "env with values");
  await production.getByRole("form", { name: "Editar PUBLIC_SITE_URL em Produção" }).getByRole("textbox").fill("https://www.clinicasorrisoperfeito.com.br/");
  await expectReachable(page, production.getByRole("button", { name: "Salvar" }), "env Salvar");
  await expectReachable(page, production.getByRole("button", { name: "Cancelar" }), "env Cancelar");
  await expectReachable(page, production.getByRole("button", { name: "Copiar valor de PUBLIC_SITE_URL" }), "env copy value");
  await expectReachable(page, production.getByRole("button", { name: "Remover STRIPE_SECRET_KEY de Produção" }), "env remove");
  await expectReachable(page, production.getByRole("button", { name: "Remover selecionadas" }), "env bulk remove");

  await page.goto(`/dashboard/projetos/${projectId}/auth`);
  await settled(page);
  await page.getByRole("checkbox", { name: "Selecionar Google" }).check();
  await expectNoSidewaysScroll(page, "auth with a provider");
  await expectTouchTargets(page, "auth with a provider");
  await expectReachable(page, page.getByRole("button", { name: "Copiar URL de retorno do GitHub" }), "GitHub callback copy");
  await expectReachable(page, page.getByRole("region", { name: "Ações em lote" }).getByRole("button", { name: "Remover" }), "providers bulk remove");

  await page.goto(`/dashboard/projetos/${projectId}/dominios`);
  await settled(page);
  await page.getByText("Selecionar todos").click();
  await expectNoSidewaysScroll(page, "domains");
  await expectTouchTargets(page, "domains");
  for (const name of ["Verificar agora", "Remover"]) {
    for (const button of await page.locator("main li").getByRole("button", { name, exact: true }).all()) await expectReachable(page, button, `domain ${name}`);
  }
  await expectReachable(page, page.getByRole("region", { name: "Ações em lote" }).getByRole("button", { name: "Verificar" }), "domains bulk verify");

  await page.goto(`/dashboard/projetos/${projectId}/banco`);
  await settled(page);
  await expectNoSidewaysScroll(page, "database");
  await expectTouchTargets(page, "database");
  await expectReachable(page, page.getByRole("button", { name: "Copiar endereço mascarado" }), "database url copy");
});

test("the Auth guide installs @manyforge/auth from npm and reads the user on the server with getUser", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await routeFixtures(page);
  await page.goto(`/dashboard/projetos/${projectId}/auth`);
  await signedIn(page);
  await settled(page);
  const guide = page.getByRole("region", { name: "Como usar no seu projeto" });
  await expect(guide.getByLabel("instalar o pacote", { exact: true })).toHaveText("npm install @manyforge/auth");
  await expect(guide.getByLabel("usuário no servidor", { exact: true })).toContainText('import { getUser, type GatewayUser } from "@manyforge/auth/server"');
  await expect(guide.getByLabel("página protegida no Astro", { exact: true })).toContainText("getUser(Astro.request)");
  await expect(guide.getByLabel("rota protegida no Elysia", { exact: true })).toContainText('new Elysia().get("/conta", ({ request }) => {');
  await expect(guide.getByLabel("rota protegida no Elysia", { exact: true })).toContainText("return `Logado como ${user.email}`;");
  await expect(guide.locator("#auth-guide-trust")).toContainText("Só confie nesse resultado com o app atrás da ManyForge");
  await expect(guide).not.toContainText("workspace");
  await expect(guide).not.toContainText("Buffer");
  await expectNoSidewaysScroll(page, "auth guide");
  await expectReachable(page, guide.getByRole("button", { name: "Copiar: instalar o pacote" }), "copy npm install");
  await expectReachable(page, guide.getByRole("button", { name: "Copiar: usuário no servidor" }), "copy getUser snippet");
});

test("bulk: select previews on a phone and delete them at once", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/dashboard/projetos/${projectId}/previews`);
  await signedIn(page);
  await settled(page);
  const probe = await api(page, "POST", `/v1/projects/${projectId}/previews/batch`, { action: "restart", previewIds: [] });
  if (probe.status === 404 || probe.status === 405) {
    // The batch route ships with the server change that adds it. Until this server has it, ONLY that route is stubbed here, with
    // the documented contract carried out through the real per-item DELETE route, so the UI path still runs against real data.
    test.info().annotations.push({ type: "stub", description: `POST .../previews/batch answered ${probe.status}: stubbed for this run` });
    await page.route(/\/v1\/projects\/[^/]+\/previews\/batch$/, async (route) => {
      const { action, previewIds } = route.request().postDataJSON() as { action: string; previewIds: string[] };
      expect(action).toBe("delete");
      const results = [];
      for (const id of previewIds) {
        const answer = await api<{ error?: { code: string; message: string } }>(page, "DELETE", `/v1/projects/${projectId}/previews/${id}`);
        results.push(answer.status === 204 ? { id, ok: true } : { id, ok: false, error: answer.body?.error ?? { code: "unexpected_error", message: "" } });
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ results }) });
    });
  }

  const cards = page.getByRole("list", { name: "Previews" }).getByRole("listitem");
  await expect(cards).toHaveCount(3);
  const names = await cards.locator("p.font-medium").allInnerTexts();
  await cards.nth(0).getByRole("checkbox").check();
  await cards.nth(1).getByRole("checkbox").check();
  const bar = page.getByRole("region", { name: "Ações em lote" });
  await expect(bar).toContainText("2 selecionados");
  await expectReachable(page, bar.getByRole("button", { name: "Apagar" }), "bulk Apagar");
  await bar.getByRole("button", { name: "Apagar" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("Apagar 2 previews?");
  await expect(confirm).toContainText(names[0] ?? "");
  await expect(confirm).toContainText(names[1] ?? "");
  await confirm.getByRole("button", { name: "Apagar previews" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Apagados: 2 de 2" })).toBeVisible();
  await expect(cards).toHaveCount(1);
  await expect(bar).toBeHidden();

  // Select all, then clear.
  await page.getByText("Selecionar todos").click();
  await expect(page.getByRole("region", { name: "Ações em lote" })).toContainText("1 selecionado");
  await page.getByRole("button", { name: "Limpar seleção" }).click();
  await expect(page.getByRole("region", { name: "Ações em lote" })).toBeHidden();
});

test("the online docs the guides link to exist, with the anchors used", async ({ page }) => {
  for (const [path, anchor] of [["/docs/agent-guide", "optional-project-sign-in"], ["/docs/agent-guide", "a-database-for-a-dynamic-app"], ["/docs/api", null]] as const) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    if (anchor) await expect(page.locator(`[id="${anchor}"]`), `${path}#${anchor}`).toHaveCount(1);
  }
});

test("cleanup: delete the project", async ({ page }) => {
  await page.goto("/dashboard/");
  await signedIn(page);
  expect((await api(page, "DELETE", `/v1/projects/${projectId}`, { confirm: projectId })).status).toBe(204);
});
