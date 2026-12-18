/**
 * One operator sign-in per spec file, reused by every test of the file through Playwright's `storageState`. The server allows
 * 20 login attempts per client address per 15 minutes (docs/api.md, `POST /v1/dashboard/session`), and the whole suite runs
 * from one address: signing in again in every test would trip that limit, which is the server working as intended.
 * dashboard.spec.ts keeps its own per-test sign-ins, because the login itself is what it tests.
 */
import { join } from "node:path";
import { type Browser, expect, type Page, type TestInfo } from "@playwright/test";
import { OPERATOR_PASSWORD } from "./global-setup";

/** Inside the gitignored output directory; the file holds a live session cookie of the throwaway test server only. */
export const sessionFile = (name: string): string => join(import.meta.dirname, ".results", `session-${name}.json`);

export async function signInOnce(browser: Browser, testInfo: TestInfo, file: string): Promise<void> {
  // Explicitly empty: Playwright applies the file's `test.use` options to this context too, including the stored state
  // that this sign-in is about to write.
  const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, ignoreHTTPSErrors: true, storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto("/dashboard/login");
  await page.getByLabel("Senha").fill(OPERATOR_PASSWORD);
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await context.storageState({ path: file });
  await context.close();
}

/** The stored session was accepted: the signed-in shell (`main#main`, the login page has none) is shown. */
export async function signedIn(page: Page): Promise<void> {
  await expect(page.locator("main#main")).toBeVisible();
  await expect(page).not.toHaveURL(/\/login/);
}
