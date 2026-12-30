/**
 * Internet access in Configurações, against the real management API and supervisor over a fake sandbox (hosting-server.mjs): saved
 * before anything is published, applied to a live app, a replacement that fails and is applied again, one that outlives the request,
 * and a preview left with the previous access. What this server cannot be (an older version) is answered with fixtures. With
 * `E2E_SCREENSHOTS` (an absolute directory) it also photographs the off, on and mismatch states.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, type BrowserContextOptions, expect, type LaunchOptions, type Page, test as base } from "@playwright/test";
import { exited, freePort, MANAGEMENT_HOST, started, startTlsFront } from "./global-setup";
import { sessionFile, signedIn, signInOnce } from "./session";

type Hosting = {
  proxyPort: number;
  seed(project: { kind: "empty" | "static" | "app"; name: string; preview?: boolean }): Promise<string>;
  health(mode: "ok" | "failing" | "silent"): Promise<void>;
};

const test = base.extend<{ violations: string[] }, { hosting: Hosting; launchOptions: LaunchOptions }>({
  hosting: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixture's dependencies from this pattern
    async ({}, use) => {
      const work = mkdtempSync(join(tmpdir(), "manyforge-e2e-hosting-"));
      const [serverPort, controlPort, proxyPort] = [await freePort(), await freePort(), await freePort()];
      const server: ChildProcess = spawn(process.env.BUN ?? "bun", [resolve(import.meta.dirname, "hosting-server.mjs"), String(serverPort), String(controlPort)], { stdio: ["ignore", "pipe", "pipe"] });
      await started(server);
      const closeFront = await startTlsFront({ work, serverPort, proxyPort });
      const control = async (path: string, body: unknown) => {
        const reply = await fetch(`http://127.0.0.1:${controlPort}${path}`, { method: "POST", body: JSON.stringify(body) });
        if (!reply.ok) throw new Error(`${path}: ${reply.status} ${await reply.text()}`);
        return (await reply.json()) as { id: string };
      };
      await use({
        proxyPort,
        seed: async (project) => (await control("/seed", project)).id,
        health: async (mode) => void (await control("/health", { mode })),
      });
      await closeFront();
      server.kill("SIGTERM");
      await exited(server);
      rmSync(work, { recursive: true, force: true });
    },
    { scope: "worker" },
  ],
  // This file's browser reaches this file's server under the same management host.
  launchOptions: [async ({ hosting }, use) => use({ args: [`--host-resolver-rules=MAP ${MANAGEMENT_HOST}:443 127.0.0.1:${hosting.proxyPort}`] }), { scope: "worker" }],
  violations: [
    async ({ page }, use) => {
      const seen: string[] = [];
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => console.error(`CSPVIOLATION ${event.violatedDirective} ${event.blockedURI}`));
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

const SESSION = sessionFile("egress");
test.beforeAll(async ({ browser }, testInfo) => signInOnce(browser, testInfo, SESSION));
test.use({ storageState: SESSION });
test.afterEach(({ hosting }) => hosting.health("ok"));

const OUT = process.env.E2E_SCREENSHOTS ?? "";

const card = (page: Page) => page.getByRole("region", { name: "Acesso à internet" });
const toggle = (page: Page) => card(page).getByRole("switch", { name: "Permitir que o app acesse a internet" });
const toast = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });

async function open(page: Page, id: string): Promise<void> {
  await page.goto(`/dashboard/projetos/${id}/configuracoes`);
  await signedIn(page);
}

async function confirm(page: Page, button: "Permitir acesso" | "Desligar acesso"): Promise<void> {
  await page.getByRole("alertdialog").getByRole("button", { name: button }).click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
}

test("nothing published: the choice is saved, survives a reload and can be undone, all from the keyboard", async ({ page, hosting }) => {
  await open(page, await hosting.seed({ kind: "empty", name: "Sem publicação" }));
  await expect(toggle(page)).not.toBeChecked();
  await expect(toggle(page)).toHaveAccessibleDescription(/^Desligado: o app só alcança o próprio banco de dados.* Nada publicado ainda/);

  await toggle(page).press("Space");
  const dialog = page.getByRole("alertdialog", { name: "Permitir acesso à internet?" });
  await expect(dialog).toContainText("enviar dados para qualquer endereço público");
  await expect(dialog).not.toContainText("máquina virtual"); // nothing to replace
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(toggle(page)).not.toBeChecked();
  await expect(toggle(page)).toBeFocused();

  await toggle(page).press("Space");
  await confirm(page, "Permitir acesso");
  await expect(toggle(page)).toBeChecked();
  await expect(toast(page, "Acesso à internet ligado")).toBeVisible();
  await expect(toggle(page)).toBeFocused();
  await page.reload();
  await expect(toggle(page)).toBeChecked();
  await expect(toggle(page)).toHaveAccessibleDescription(/^Ligado: o app alcança qualquer endereço público/);

  await toggle(page).click();
  await expect(page.getByRole("alertdialog")).toContainText("param de funcionar");
  await confirm(page, "Desligar acesso");
  await expect(toggle(page)).not.toBeChecked();
  await page.reload();
  await expect(toggle(page)).not.toBeChecked();
});

test("a static site: says that it has no effect yet", async ({ page, hosting }) => {
  await open(page, await hosting.seed({ kind: "static", name: "Só estático" }));
  await expect(card(page)).toContainText("site estático: só terá efeito quando houver um app com servidor");
  await toggle(page).click();
  await confirm(page, "Permitir acesso");
  await expect(toggle(page)).toBeChecked();
  await expect(card(page).getByRole("button", { name: "Aplicar de novo" })).toHaveCount(0);
});

test("a live app: turning on replaces its VM; a failed turn-off says that it still has internet, also after a reload, until applied again", async ({ page, hosting }) => {
  await open(page, await hosting.seed({ kind: "app", name: "App no ar" }));
  await toggle(page).click();
  await expect(page.getByRole("alertdialog")).toContainText("trocado por uma nova máquina virtual, sem sair do ar");
  await confirm(page, "Permitir acesso");
  await expect(toast(page, "Acesso à internet ligado e aplicado ao app no ar")).toBeVisible();
  await expect(toggle(page)).toBeChecked();

  await hosting.health("failing");
  await toggle(page).click();
  await confirm(page, "Desligar acesso");
  const again = card(page).getByRole("button", { name: "Aplicar de novo" });
  await expect(toggle(page)).not.toBeChecked(); // what the server saved
  await expect(card(page)).toContainText("O app no ar ainda tem acesso à internet");
  await expect(card(page).getByRole("status")).toContainText("A escolha foi salva");
  await expect(card(page)).toContainText("health_check_failed");
  await expect(card(page)).not.toContainText("só alcança o próprio banco"); // not true of the running app yet
  await expect(page.locator('[data-sonner-toast][data-type="error"]')).toHaveCount(0); // it would cover the retry on a phone
  await page.reload();
  await expect(card(page)).toContainText("O app no ar ainda tem acesso à internet");
  await expect(toggle(page)).not.toBeChecked();

  await hosting.health("ok");
  await again.press("Enter");
  await expect(toast(page, "Acesso à internet desligado e aplicado ao app no ar")).toBeVisible();
  await expect(again).toHaveCount(0);
  await expect(toggle(page)).toBeFocused();
  await expect(toggle(page)).not.toBeChecked();
});

test("a replacement that outlives the request: shown as being applied, also after a reload, then done", async ({ page, hosting }) => {
  await open(page, await hosting.seed({ kind: "app", name: "App lento" }));
  await hosting.health("silent");
  await toggle(page).click();
  await confirm(page, "Permitir acesso");
  await expect(toast(page, "Escolha salva; aplicação em andamento")).toBeVisible();
  await expect(card(page)).toContainText("Aplicando. Até terminar, o app no ar continua sem internet.");
  await expect(toggle(page)).toBeDisabled();
  await page.reload();
  await expect(card(page)).toContainText("Aplicando.");
  await expect(card(page)).toContainText("reciclagem");
  await hosting.health("ok");
  await expect(card(page)).not.toContainText("Aplicando.");
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).toBeChecked();
  await expect(card(page).getByRole("button", { name: "Aplicar de novo" })).toHaveCount(0);
});

test("a running preview keeps the previous access until it is restarted in Previews", async ({ page, hosting }) => {
  await open(page, await hosting.seed({ kind: "app", name: "App com preview", preview: true }));
  await toggle(page).click();
  await confirm(page, "Permitir acesso");
  await expect(card(page)).toContainText("Há preview em execução com o acesso anterior");
  await card(page).getByRole("link", { name: "Previews" }).click();
  await page.getByRole("button", { name: /^Mais ações de / }).click();
  await page.getByRole("menuitem", { name: "Reiniciar instância" }).click();
  await expect(toast(page, "Preview reiniciando")).toBeVisible();
  await page.getByRole("link", { name: "Configurações" }).click();
  await expect(toggle(page)).toBeChecked();
  await expect(card(page)).not.toContainText("Há preview em execução");
});

test("an earlier version that is still being shut down: said with a retry that sends the same choice (fixtures)", async ({ page, hosting }) => {
  const id = await hosting.seed({ kind: "app", name: "Versão antiga encerrando" });
  const digest = "a".repeat(64);
  const instance = { id: "rin_1", kind: "production", digest, state: "ready", egress: "none" };
  let pending = true;
  const sent: unknown[] = [];
  await page.route(/\/v1\/projects\/[^/]+\/runtime$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ group: null, egress: "none", ...(pending ? { egressCleanupPending: true } : {}), production: { digest, dynamic: true, state: "ready", instance }, lastRollout: null, instances: [instance] }),
    }),
  );
  await page.route(/\/runtime\/egress$/, (route) => {
    sent.push(route.request().postDataJSON());
    pending = sent.length < 2; // the first retry does not get it done either
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ egress: "none", rollout: null, ...(pending ? { cleanupPending: true } : {}) }) });
  });

  await open(page, id);
  await expect(card(page)).toContainText("Uma versão anterior ainda está sendo encerrada");
  await expect(card(page)).toContainText("Ela pode ainda ter acesso à internet. O servidor tenta de novo sozinho.");
  await expect(card(page).getByRole("button", { name: "Aplicar de novo" })).toHaveCount(0);
  if (OUT) await card(page).screenshot({ path: join(OUT, "cleanup-pending.png") });
  const again = card(page).getByRole("button", { name: "Tentar de novo" });
  await again.press("Enter");
  await expect(toast(page, "Uma versão anterior ainda está sendo encerrada")).toBeVisible();
  await expect(again).toBeEnabled();
  await expect(again).toBeFocused();
  await again.press("Enter");
  await expect(card(page)).not.toContainText("sendo encerrada");
  await expect(toggle(page)).toBeFocused();
  expect(sent).toEqual([{ egress: "none" }, { egress: "none" }]);
});

test("servers that cannot change it: the card is not shown, or goes away once the server says so (fixtures)", async ({ page, hosting }) => {
  const id = await hosting.seed({ kind: "app", name: "Servidor antigo" });
  const heading = page.getByRole("heading", { name: "Apagar projeto" });
  const digest = "a".repeat(64);
  const old = { group: null, egress: "none", production: null, lastRollout: null, instances: [] as unknown[] };
  let answer: { status: number; body: unknown } = { status: 200, body: { ...old, egress: undefined } };
  await page.route(/\/v1\/projects\/[^/]+\/runtime$/, (route) => route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) }));
  await page.route(/\/runtime\/egress$/, (route) => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "no such route" } }) }));

  await open(page, id);
  await expect(heading).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  // An app runs, but its instance does not say its policy: a server from before the setting could be changed.
  const instance = { id: "rin_1", kind: "production", digest, state: "ready" };
  answer = { status: 200, body: { ...old, production: { digest, dynamic: true, state: "ready", instance }, instances: [instance] } };
  await page.reload();
  await expect(heading).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  answer = { status: 503, body: { error: { code: "runtime_unavailable", message: "dynamic hosting is not available on this server" } } };
  await page.reload();
  await expect(heading).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  // Nothing runs, so only the change itself reveals it.
  answer = { status: 200, body: old };
  await page.reload();
  await toggle(page).click();
  await confirm(page, "Permitir acesso");
  await expect(toast(page, "Este servidor não tem esse recurso")).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

const SHOTS: ReadonlyArray<{ name: string; options: BrowserContextOptions }> = [
  { name: "desktop-light", options: { viewport: { width: 1280, height: 800 }, colorScheme: "light" } },
  { name: "desktop-dark", options: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" } },
  { name: "375-light", options: { viewport: { width: 375, height: 812 }, colorScheme: "light" } },
  { name: "375-dark", options: { viewport: { width: 375, height: 812 }, colorScheme: "dark" } },
];

async function shootPage(browser: Browser, options: BrowserContextOptions, baseURL: string | undefined, use: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ ...options, ...(baseURL ? { baseURL } : {}), ignoreHTTPSErrors: true, locale: "pt-BR", storageState: SESSION });
  await use(await context.newPage());
  await context.close();
}

for (const shot of SHOTS) {
  test(`the card fits at ${shot.name}: off, on, confirmation and mismatch`, async ({ browser, hosting, baseURL }) => {
    const id = await hosting.seed({ kind: "app", name: `Clínica Sorriso (${shot.name})`, preview: true });
    await shootPage(browser, shot.options, baseURL, async (page) => {
      const photograph = async (name: string) => {
        const widths = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
        expect(widths.document, `${name}: the page is wider than the screen`).toBeLessThanOrEqual(widths.viewport);
        if (!OUT) return;
        mkdirSync(OUT, { recursive: true });
        if (name !== "confirm") await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(OUT, `${shot.name}-${name}.png`), fullPage: name !== "confirm", animations: "disabled" });
      };
      await open(page, id);
      await expect(toggle(page)).not.toBeChecked();
      await photograph("1-off");
      await toggle(page).click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      await photograph("confirm");
      await confirm(page, "Permitir acesso");
      await expect(toggle(page)).toBeChecked();
      await open(page, id); // without the toast
      await expect(toggle(page)).toBeChecked();
      await photograph("2-on");
      await hosting.health("failing");
      await toggle(page).click();
      await confirm(page, "Desligar acesso");
      await expect(card(page).getByRole("button", { name: "Aplicar de novo" })).toBeVisible();
      await photograph("3-mismatch");
    });
  });
}
