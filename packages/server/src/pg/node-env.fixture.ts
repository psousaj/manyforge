/**
 * Child process of the NODE_ENV test in auth-routing.pgtest.ts: builds one Better Auth instance
 * exactly like the instance manager does, against an already provisioned database, performs a fixed
 * series of requests and prints what it observed as JSON. Better Auth reads NODE_ENV once, when it
 * is imported, so each NODE_ENV value needs its own process.
 */
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import { betterAuth } from "better-auth";
import { ProcessRateLimiter, runtimeOptions } from "@manyforge/auth-service";

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
};
const origin = env("FIXTURE_ORIGIN");
const host = new URL(origin).host;
const pool = new Pool({ connectionString: env("FIXTURE_CONNECTION"), max: 3 });
const auth = betterAuth(
  runtimeOptions({
    dialect: new PostgresDialect({ pool }),
    siteOrigin: origin,
    secret: { version: 1, value: env("FIXTURE_SECRET") },
    providers: [],
    rateLimitStorage: new ProcessRateLimiter().storageFor("fixture"),
    log: () => {}, // the instance manager redacts and routes these; here only the global console is of interest
  }),
);

const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) =>
  auth.handler(
    new Request(`https://${host}${path}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", "x-manyforge-client-ip": "203.0.113.9", ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
const names = (response: Response) =>
  response.headers.getSetCookie().map((cookie) => cookie.split("=")[0] as string).sort();

const errorPage = await call("/api/auth/error?error=ACCESS_DENIED&error_description=x");
const hostile = await call("/api/auth/sign-up/email", {
  method: "POST",
  headers: { origin: "https://evil.example" },
  body: { email: "evil@example.com", password: "correct horse battery", name: "E" },
});
const signUp = await call("/api/auth/sign-up/email", {
  method: "POST",
  headers: { origin },
  body: { email: env("FIXTURE_EMAIL"), password: "correct horse battery", name: "F" },
});
const signIns: number[] = [];
for (let i = 0; i < 4; i++) {
  const response = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin },
    body: { email: "nobody@example.com", password: "wrong password!" },
  });
  signIns.push(response.status);
}
await pool.end();
process.stdout.write(
  JSON.stringify({
    errorPage: {
      status: errorPage.status,
      location: errorPage.headers.get("location"),
      contentType: errorPage.headers.get("content-type"),
    },
    hostileOrigin: hostile.status,
    signUp: { status: signUp.status, cookies: names(signUp) },
    signIns,
  }),
);
process.exit(0);
