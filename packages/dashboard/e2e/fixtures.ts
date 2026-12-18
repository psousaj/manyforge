/**
 * FIXTURE responses for states the static test server cannot produce (env values with the secret flag, Auth enabled with a
 * provider, custom domains, a database): only the GET of those four project routes is answered here. Used for layout checks and
 * screenshots, never as evidence about the server.
 */
import type { Page } from "@playwright/test";

export async function routeFixtures(page: Page): Promise<void> {
  const site = "https://clinica-sorriso.forge-sites.example";
  const now = new Date().toISOString();
  const fixtures: Record<string, unknown> = {
    env: {
      scopes: [
        {
          scope: "production", revision: 7, updatedAt: now, managed: ["DATABASE_URL"],
          names: ["DATABASE_URL", "STRIPE_SECRET_KEY", "PUBLIC_SITE_URL", "SENTRY_DSN"],
          variables: [
            { name: "STRIPE_SECRET_KEY", secret: true },
            { name: "PUBLIC_SITE_URL", secret: false, value: "https://www.clinicasorrisoperfeito.com.br/agendamento-online" },
            { name: "SENTRY_DSN", secret: true },
          ],
        },
        { scope: "preview", revision: 2, updatedAt: now, managed: ["DATABASE_URL"], names: ["DATABASE_URL", "PUBLIC_SITE_URL"], variables: [{ name: "PUBLIC_SITE_URL", secret: false, value: "https://preview.example" }] },
      ],
    },
    auth: {
      enabled: true, state: "ready", emailPassword: { enabled: true },
      providers: [{ id: "google", enabled: true, clientId: "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com" }],
      authUrl: `${site}/api/auth`,
      callbackUrls: { google: `${site}/api/auth/callback/google`, github: `${site}/api/auth/callback/github` },
    },
    domains: {
      domains: [
        { hostname: "www.clinicasorrisoperfeito.com.br", state: "active", mode: "serve", primary: true, url: "https://www.clinicasorrisoperfeito.com.br/", dnsInstructions: [], createdAt: now, lastCheckedAt: now, providerStatus: "active", sslStatus: "active" },
        {
          hostname: "clinicasorrisoperfeito.com.br", state: "pending_verification", mode: "redirect", primary: false, redirectsTo: "www.clinicasorrisoperfeito.com.br", createdAt: now, lastCheckedAt: null,
          dnsInstructions: [
            { type: "TXT", name: "_manyforge.clinicasorrisoperfeito.com.br", value: "mf-verify=7f3c2a9e1b4d6f8a0c2e4f6a8b0d2f4a", purpose: "verification", required: true },
            { type: "CNAME", name: "clinicasorrisoperfeito.com.br", value: "custom.forge-sites.example", purpose: "routing", required: true, note: "Só funciona com CNAME flattening." },
          ],
        },
      ],
    },
    database: { production: { name: "mfp_dbd34ada63f84ede8448fbf4a2501c3c", state: "ready", url: "postgres://mfp_dbd34ada63f84ede8448fbf4a2501c3c:****@10.0.0.2:5432/mfp_dbd34ada63f84ede8448fbf4a2501c3c?sslmode=disable", sizeBytes: 52_428_800, measurementStale: false, quotaBytes: 1_073_741_824, quotaWarning: false, connectionLimit: 5, envName: "DATABASE_URL" } },
  };
  await page.route(/\/v1\/projects\/[^/]+\/(env|auth|domains|database)$/, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const key = new URL(route.request().url()).pathname.split("/").pop() as string;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(fixtures[key]) });
  });
}
