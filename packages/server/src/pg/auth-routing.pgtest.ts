/**
 * Real-PostgreSQL, real-Better-Auth acceptance tests for ManyForge Auth routing, driven through
 * `server.fetch` (the same entry Bun.serve uses). Run with `bun run test:pg`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMigrations } from "better-auth/db/migration";
import { PostgresDialect } from "kysely";
import { Client, Pool } from "pg";
import { openArtifactStore, type ArtifactStore } from "@manyforge/artifacts";
import {
  AuthCapacityError,
  AuthInstanceManager,
  AuthProvisioner,
  MIN_AVAILABLE_CONNECTIONS,
  quoteIdentifier,
  requiredMaxConnections,
  verifyConnectionCapacity,
  createAuthCrypto,
  deriveProjectNames,
  providerSecretColumn,
  ProcessRateLimiter,
  runtimeOptions,
  type AuthCrypto,
  type AuthRoutes,
} from "@manyforge/auth-service";
import { createPreviewAccessToken, projectSiteLabel, type PeerInfo } from "@manyforge/gateway";
import { DeploymentStore, PreviewStore, ProjectAuthStore, openStorage, type Storage } from "@manyforge/storage";
import { createServer, type Server } from "../server";
import { MGMT, PREVIEW_BASE, SECRET, SITE_BASE } from "../test-support";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}
const SESSION_COOKIE = "__Host-mf_auth.session_token";
const PASSWORD = "correct horse battery";
const TRUSTED_PROXY = "10.0.0.1";

type Env = {
  readonly server: Server;
  readonly storage: Storage;
  readonly store: ProjectAuthStore;
  readonly crypto: AuthCrypto;
  readonly provisioner: AuthProvisioner;
  readonly manager: AuthInstanceManager;
  readonly artifacts: ArtifactStore;
  readonly previews: PreviewStore;
  readonly clock: { now: number };
  /** What the gateways handed to the auth service, as seen just before it. */
  readonly seen: { projectId: string; cookie: string | null; surface: string | undefined; clientIp: string | null }[];
  readonly logs: string[];
  readonly workDir: string;
};

let envs: Env[] = [];
let ipCounter = 0;
/** A distinct client address per test so rate limits of one test never leak into another. */
const freshIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;
const peer = (address: string): PeerInfo => ({ requestIP: () => ({ address }) });

async function makeEnv(options: { maxInstances?: number } = {}): Promise<Env> {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-auth-e2e-")));
  await chmod(workDir, 0o700);
  const storeRoot = join(workDir, "store");
  await mkdir(storeRoot, { mode: 0o700 });
  const artifacts = await openArtifactStore({
    root: storeRoot,
    limits: { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 },
  });
  const storage = openStorage(":memory:");
  const clock = { now: Date.now() };
  const store = new ProjectAuthStore(storage.db);
  const crypto = createAuthCrypto({ masterKey: randomBytes(32) });
  const provisioner = new AuthProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, crypto });
  const logs: string[] = [];
  const manager = new AuthInstanceManager({
    store,
    provisioner,
    crypto,
    siteOrigin: (id) => {
      const label = projectSiteLabel(id);
      return label === undefined ? undefined : `https://${label}.${SITE_BASE}`;
    },
    onLog: (line) => logs.push(line),
    clock: () => clock.now,
    ...(options.maxInstances !== undefined ? { maxInstances: options.maxInstances } : {}),
  });
  const seen: Env["seen"] = [];
  const spy: AuthRoutes = {
    handle: (projectId, request, opts) => {
      seen.push({
        projectId,
        cookie: request.headers.get("cookie"),
        surface: opts?.surface,
        clientIp: request.headers.get("x-manyforge-client-ip"),
      });
      return manager.handle(projectId, request, opts);
    },
    resolveSession: (projectId, cookieHeader, surface) => manager.resolveSession(projectId, cookieHeader, surface),
  };
  const server = createServer({
    config: {
      mode: "static-artifact-only",
      managementHost: MGMT,
      previewBaseDomain: PREVIEW_BASE,
      siteBaseDomain: SITE_BASE,
      previewSecret: SECRET,
    },
    storage,
    artifacts,
    auth: spy,
    trustedProxies: [TRUSTED_PROXY],
    // The first-peer diagnostic is covered by its own tests; here it would only be console noise.
    observePeer: () => undefined,
    onInternalError: (error) => logs.push(`internal error: ${String(error)}`),
  });
  const env: Env = {
    server,
    storage,
    store,
    crypto,
    provisioner,
    manager,
    artifacts,
    previews: new PreviewStore(storage.db),
    clock,
    seen,
    logs,
    workDir,
  };
  envs.push(env);
  return env;
}

beforeEach(() => {
  envs = [];
});
afterEach(async () => {
  for (const env of envs) {
    await env.manager.close();
    await env.provisioner.close();
    env.storage.close();
    await rm(env.workDir, { recursive: true, force: true });
  }
});

/**
 * Everything written to the console or the process streams while `work` runs. A hit means a log
 * line the instance manager's redactor never saw.
 */
async function captureOutput<T>(work: () => Promise<T>): Promise<{ result: T; output: string[] }> {
  const output: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
    spyOn(console, name).mockImplementation((...args: unknown[]) => void output.push(`console.${name}: ${args.map(String).join(" ")}`)),
  );
  const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    output.push(`stderr: ${String(chunk)}`);
    return true;
  }) as never);
  const stdout = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    output.push(`stdout: ${String(chunk)}`);
    return true;
  }) as never);
  try {
    return { result: await work(), output };
  } finally {
    for (const spy of spies) spy.mockRestore();
    stderr.mockRestore();
    stdout.mockRestore();
  }
}

async function newProvisionedProject(env: Env): Promise<string> {
  const id = new DeploymentStore(env.storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  const result = await env.provisioner.ensureProvisioned(id);
  if (!result.ok) throw new Error(`provisioning failed: ${JSON.stringify(result.error)}`);
  return id;
}

const siteHost = (id: string) => `${projectSiteLabel(id)}.${SITE_BASE}`;
const siteOrigin = (id: string) => `https://${siteHost(id)}`;

type Reply = { status: number; headers: Headers; text: string; json: any };

async function send(
  env: Env,
  host: string,
  path: string,
  init: RequestInit & { ip?: string } = {},
): Promise<Reply> {
  const { ip, ...rest } = init;
  const response = await env.server.fetch(new Request(`https://${host}${path}`, rest), peer(ip ?? freshIp()));
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function postJson(env: Env, host: string, path: string, body: unknown, extra: { ip?: string; headers?: Record<string, string> } = {}) {
  return send(env, host, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: `https://${host}`, ...extra.headers },
    ...(extra.ip !== undefined ? { ip: extra.ip } : {}),
  });
}

const signUp = (env: Env, host: string, email: string, extra: { ip?: string; headers?: Record<string, string> } = {}) =>
  postJson(env, host, "/api/auth/sign-up/email", { email, password: PASSWORD, name: "Test User" }, extra);
const signIn = (env: Env, host: string, email: string, password: string, extra: { ip?: string } = {}) =>
  postJson(env, host, "/api/auth/sign-in/email", { email, password }, extra);

function sessionCookie(reply: Reply): string {
  const cookie = reply.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (cookie === undefined) throw new Error(`no session cookie; status ${reply.status} body ${reply.text}`);
  return (cookie.split(";")[0] as string).trim();
}

async function withDb<T>(project: string, work: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(SUPERUSER_URL as string);
  url.pathname = `/${deriveProjectNames(project).database}`;
  const client = new Client({ connectionString: url.toString() });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
async function withSuper<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: SUPERUSER_URL as string });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
const emailsIn = (project: string) =>
  withDb(project, async (db) => (await db.query<{ email: string }>('SELECT email FROM auth."user" ORDER BY email')).rows.map((r) => r.email));
const connectionsOf = (project: string) =>
  withSuper(async (c) => {
    const { rows } = await c.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE usename = $1", [deriveProjectNames(project).runtimeRole]);
    return rows.map((r) => r.pid).sort((a, b) => a - b);
  });
async function eventually<T>(work: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  let last!: T;
  for (let i = 0; i < 60; i++) {
    last = await work();
    if (ok(last)) return last;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(last)}`);
}

/** A preview of the project, with the host-only cookie that opens it. */
async function openPreview(env: Env, project: string) {
  const enc = new TextEncoder();
  const body = "<h1>preview</h1>";
  const { createHash } = await import("node:crypto");
  const { artifact } = await env.artifacts.commit({
    projectId: project,
    manifest: { version: 1, entries: [{ path: "index.html", size: enc.encode(body).length, sha256: createHash("sha256").update(body).digest("hex") }] },
    files: [{ path: "index.html", chunks: [enc.encode(body)] }],
  });
  const created = env.previews.create({ projectId: project, digest: artifact.digest, ttlMs: 600_000 });
  if (!created.ok) throw new Error("preview failed");
  const host = `${created.previewId}.preview.${PREVIEW_BASE}`;
  const token = createPreviewAccessToken({ secret: SECRET, previewId: created.previewId, expiresAt: Date.now() + 60_000 });
  const exchange = await send(env, host, `/?mf_token=${token}`);
  expect(exchange.status).toBe(303);
  const cookie = ((exchange.headers.get("set-cookie") as string).split(";")[0] as string).trim();
  return { host, origin: `https://${host}`, cookie, id: created.previewId };
}

describe("sign-up, sessions and cookies on the site host", () => {
  test("sign-up sets a host-only __Host-mf_auth.session_token and get-session works with it", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const up = await signUp(env, siteHost(a), "ada@example.com");
    expect(up.status).toBe(200);
    expect(up.json.user.email).toBe("ada@example.com");
    expect(up.headers.get("cache-control")).toBe("no-store");
    expect(up.headers.get("x-content-type-options")).toBe("nosniff");
    expect(up.headers.get("access-control-allow-origin")).toBeNull();
    const cookies = up.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) expect(cookie.startsWith("__Host-mf_auth.")).toBe(true);
    const raw = cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) as string;
    expect(raw).toBeDefined();
    expect(raw).toMatch(/;\s*Secure/i);
    expect(raw).toMatch(/;\s*HttpOnly/i);
    expect(raw).toMatch(/;\s*Path=\//i);
    expect(raw).toMatch(/;\s*SameSite=Lax/i);
    expect(raw).not.toMatch(/;\s*Domain=/i); // host-only
    // autoSignIn: the same response already carries a session.
    const session = await send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie: sessionCookie(up) } });
    expect(session.status).toBe(200);
    expect(session.json.user.email).toBe("ada@example.com");
    expect(await emailsIn(a)).toEqual(["ada@example.com"]);
    expect(env.logs.filter((l) => l.includes("error"))).toEqual([]);
  });

  test("a cookie of site A sent to site B gives no session; the same email registers in both with separate rows", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    const upA = await signUp(env, siteHost(a), "same@example.com");
    expect(upA.status).toBe(200);
    const cookieA = sessionCookie(upA);

    const asB = await send(env, siteHost(b), "/api/auth/get-session", { headers: { cookie: cookieA } });
    expect(asB.status).toBe(200);
    expect(asB.json).toBeNull();

    const upB = await signUp(env, siteHost(b), "same@example.com");
    expect(upB.status).toBe(200);
    expect(upB.json.user.id).not.toBe(upA.json.user.id);
    expect(await emailsIn(a)).toEqual(["same@example.com"]);
    expect(await emailsIn(b)).toEqual(["same@example.com"]);
    // Each store holds exactly its own session and no foreign one.
    const sessions = (project: string) =>
      withDb(project, async (db) => (await db.query('SELECT count(*)::int AS n FROM auth."session"')).rows[0].n as number);
    expect(await sessions(a)).toBe(1);
    expect(await sessions(b)).toBe(1);
    // Signing in on B with A's password works only because it is B's own copy of the user.
    expect((await signIn(env, siteHost(b), "same@example.com", PASSWORD)).status).toBe(200);
    expect((await signIn(env, siteHost(a), "same@example.com", "wrong password!")).status).toBe(401);
  });

  test("a duplicate email in the same project is refused", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    expect((await signUp(env, siteHost(a), "dup@example.com")).status).toBe(200);
    const again = await signUp(env, siteHost(a), "dup@example.com");
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.status).toBeLessThan(500);
    expect(await emailsIn(a)).toEqual(["dup@example.com"]);
  });

  test("passwords outside 8..128 characters are refused", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const short = await postJson(env, siteHost(a), "/api/auth/sign-up/email", { email: "s@example.com", password: "short", name: "S" });
    expect(short.status).toBe(400);
    const long = await postJson(env, siteHost(a), "/api/auth/sign-up/email", { email: "l@example.com", password: "x".repeat(129), name: "L" });
    expect(long.status).toBe(400);
    expect(await emailsIn(a)).toEqual([]);
  });
});

describe("resolveSession for SSR apps (ADR 0014 B6)", () => {
  test("resolves the signed-in user, caches it, and sign-out evicts it", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const up = await signUp(env, siteHost(a), "resolve@example.com");
    const cookie = sessionCookie(up);

    const resolution = await env.manager.resolveSession(a, cookie, "site");
    expect(resolution).toMatchObject({ email: "resolve@example.com", name: "Test User", emailVerified: false });
    expect(resolution).toHaveProperty("userId");
    expect(resolution).toHaveProperty("sessionId");
    expect(resolution).toHaveProperty("expiresAt");

    // No cookie: anonymous (no lookup). Unknown project: disabled.
    expect(await env.manager.resolveSession(a, null, "site")).toBe("anonymous");
    expect(await env.manager.resolveSession("prj_00000000-0000-4000-8000-000000000000", cookie, "site")).toBe("disabled");

    // Sign-out ends the session: the same token is anonymous right away (the cached entry was evicted).
    const out = await postJson(env, siteHost(a), "/api/auth/sign-out", {}, { headers: { cookie } });
    expect(out.status).toBe(200);
    expect(await env.manager.resolveSession(a, cookie, "site")).toBe("anonymous");
  });

  test("sign-out cannot leave an SSR cache alias for Better Auth's malformed quoted duplicate cookie", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const up = await signUp(env, siteHost(a), "cookie-alias@example.com");
    const cookie = sessionCookie(up);
    expect(await env.manager.resolveSession(a, cookie, "site")).toMatchObject({ email: "cookie-alias@example.com" });

    // better-call uses the first duplicate and, when the value starts with a quote, removes its
    // first and last characters even if the closing quote is missing. The remaining URL-encoded
    // value decodes to the same token that the ordinary cookie carries.
    const [name, value] = cookie.split("=", 2);
    const acceptedAlias = `${name}="${value}x; ${cookie}`;
    const out = await postJson(env, siteHost(a), "/api/auth/sign-out", {}, { headers: { cookie: acceptedAlias } });
    expect(out.status).toBe(200);

    // A different spelling must not hit a positive entry warmed before sign-out.
    expect(await env.manager.resolveSession(a, cookie, "site")).toBe("anonymous");
  });

  test("SSR resolution never refreshes a refresh-due session; the browser Auth route still renews with the cookie", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const up = await signUp(env, siteHost(a), "readonly@example.com");
    const cookie = sessionCookie(up);
    const expiryOf = () =>
      withDb(a, async (db) => {
        const { rows } = await db.query<{ expiresAt: Date }>(
          'SELECT "expiresAt" FROM auth."session" ORDER BY "createdAt" DESC LIMIT 1',
        );
        return rows[0]?.expiresAt;
      });
    // Default session lives 7 days and refreshes after 1 day; an hour from now is valid but refresh-due.
    const due = new Date(Date.now() + 3_600_000);
    await withDb(a, (db) => db.query('UPDATE auth."session" SET "expiresAt" = $1', [due]));
    const before = await expiryOf();
    expect(before).toBeInstanceOf(Date);

    const resolution = await env.manager.resolveSession(a, cookie, "site");
    expect(resolution).toMatchObject({ email: "readonly@example.com" });
    expect((resolution as { expiresAt: string }).expiresAt).toBe(before!.toISOString());
    const afterSsr = await expiryOf();
    expect(afterSsr?.toISOString()).toBe(before!.toISOString()); // SSR was a read: no expiry write

    // The normal browser get-session route still refreshes the refresh-due session and sends the cookie.
    const renewed = await send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie } });
    expect(renewed.status).toBe(200);
    expect(renewed.json.user.email).toBe("readonly@example.com");
    expect(renewed.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    const afterBrowser = await expiryOf();
    expect(afterBrowser).toBeInstanceOf(Date);
    expect(afterBrowser!.getTime()).toBeGreaterThan(before!.getTime() + 3_600_000);
  });
});

describe("preview host", () => {
  test("without the preview cookie: the empty 404; with it: A's store, and the preview cookie is never forwarded", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const p = await openPreview(env, a);

    const without = await postJson(env, p.host, "/api/auth/sign-up/email", { email: "p@example.com", password: PASSWORD, name: "P" });
    expect(without.status).toBe(404);
    expect(without.text).toBe("");
    expect(await emailsIn(a)).toEqual([]);
    expect(env.seen).toEqual([]);

    const up = await postJson(env, p.host, "/api/auth/sign-up/email", { email: "p@example.com", password: PASSWORD, name: "P" }, { headers: { cookie: p.cookie } });
    expect(up.status).toBe(200);
    expect(up.headers.get("x-robots-tag")).toBe("noindex");
    expect(await emailsIn(a)).toEqual(["p@example.com"]); // the project's one shared store
    // What the auth service received had no preview cookie.
    expect(env.seen).toHaveLength(1);
    expect(env.seen[0]).toMatchObject({ projectId: a, surface: "preview" });
    expect(env.seen[0]?.cookie ?? "").not.toContain("mf_preview");

    // A2: a static baseURL (the site origin) still serves the preview host, and the cookie is
    // host-only on the preview host.
    const raw = up.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`)) as string;
    expect(raw).toBeDefined();
    expect(raw).not.toMatch(/;\s*Domain=/i);
    const sessionHere = await send(env, p.host, "/api/auth/get-session", { headers: { cookie: `${p.cookie}; ${sessionCookie(up)}` } });
    expect(sessionHere.status).toBe(200);
    expect(sessionHere.json.user.email).toBe("p@example.com");
    // Preview and production share the project's user store: the preview's session token is a real
    // session of that store, so it is valid if presented to the site. What keeps the two sessions
    // apart in a browser is that both cookies are host-only (no Domain, asserted above), so a
    // browser never sends one host's cookie to the other.
    const onSite = await send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie: sessionCookie(up) } });
    expect(onSite.status).toBe(200);
    expect(onSite.json.user.email).toBe("p@example.com");
    // Signing in on the site is a second, distinct session of the same user.
    const siteSignIn = await signIn(env, siteHost(a), "p@example.com", PASSWORD);
    expect(siteSignIn.status).toBe(200);
    expect(siteSignIn.json.user.id).toBe(up.json.user.id);
    expect(sessionCookie(siteSignIn)).not.toBe(sessionCookie(up));
    expect(siteSignIn.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))).not.toMatch(/;\s*Domain=/i);
  });

  test("a preview of A never reaches B's store, whatever the cookie says", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    const pa = await openPreview(env, a);
    await postJson(env, pa.host, "/api/auth/sign-up/email", { email: "only-a@example.com", password: PASSWORD, name: "A" }, { headers: { cookie: pa.cookie } });
    expect(await emailsIn(a)).toEqual(["only-a@example.com"]);
    expect(await emailsIn(b)).toEqual([]);
  });

  test("social sign-in is not offered on a preview; config lists no providers there", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const p = await openPreview(env, a);
    const social = await postJson(env, p.host, "/api/auth/sign-in/social", { provider: "google" }, { headers: { cookie: p.cookie } });
    expect(social.status).toBe(404);
    const config = await send(env, p.host, "/api/auth/mf/config", { headers: { cookie: p.cookie } });
    expect(config.json).toEqual({ enabled: true, emailPassword: true, providers: [] });
  });
});

describe("CSRF and origins", () => {
  test("a POST whose Origin is another project, or another preview of the same project, is rejected", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    const p1 = await openPreview(env, a);
    const p2 = await openPreview(env, a);

    const hostile = [siteOrigin(b), p2.origin, "https://evil.example", "null"];
    for (const origin of hostile) {
      const onSite = await signUp(env, siteHost(a), `x${hostile.indexOf(origin)}@example.com`, { headers: { origin } });
      expect(onSite.status).toBe(403);
    }
    for (const origin of [siteOrigin(b), p2.origin, "https://evil.example"]) {
      const onPreview = await postJson(env, p1.host, "/api/auth/sign-up/email", { email: "y@example.com", password: PASSWORD, name: "Y" }, { headers: { cookie: p1.cookie, origin } });
      expect(onPreview.status).toBe(403);
    }
    expect(await emailsIn(a)).toEqual([]);

    // Controls: the right origins work, on the site and on the preview.
    expect((await signUp(env, siteHost(a), "ok-site@example.com")).status).toBe(200);
    const onPreview = await postJson(env, p1.host, "/api/auth/sign-up/email", { email: "ok-prev@example.com", password: PASSWORD, name: "P" }, { headers: { cookie: p1.cookie } });
    expect(onPreview.status).toBe(200);
  });

  test("a cross-origin POST carrying a session cookie cannot sign out or change the session", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const cookie = sessionCookie(await signUp(env, siteHost(a), "victim@example.com"));
    const forged = await send(env, siteHost(a), "/api/auth/sign-out", {
      method: "POST",
      body: "{}",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
    });
    expect(forged.status).toBe(403);
    const session = await send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie } });
    expect(session.json.user.email).toBe("victim@example.com");
  });
});

describe("rate limits", () => {
  test("the 4th sign-in in 10 s is 429; project A being limited does not limit B", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    const ip = freshIp();
    for (let i = 0; i < 3; i++) expect((await signIn(env, siteHost(a), "nobody@example.com", PASSWORD, { ip })).status).toBe(401);
    const limited = await signIn(env, siteHost(a), "nobody@example.com", PASSWORD, { ip });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect((await signIn(env, siteHost(b), "nobody@example.com", PASSWORD, { ip })).status).toBe(401);
    // Another client address of A is separate.
    expect((await signIn(env, siteHost(a), "nobody@example.com", PASSWORD, { ip: freshIp() })).status).toBe(401);
  });

  test("limits survive eviction of the instance", async () => {
    const env = await makeEnv({ maxInstances: 1 });
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    const ip = freshIp();
    for (let i = 0; i < 3; i++) expect((await signIn(env, siteHost(a), "n@example.com", PASSWORD, { ip })).status).toBe(401);
    expect(env.manager.has(a)).toBe(true);
    // B needs the only slot: A is evicted (idle), then comes back as a new instance.
    expect((await signIn(env, siteHost(b), "n@example.com", PASSWORD, { ip })).status).toBe(401);
    expect(env.manager.has(a)).toBe(false);
    const again = await signIn(env, siteHost(a), "n@example.com", PASSWORD, { ip });
    expect(again.status).toBe(429);
    expect(env.manager.has(a)).toBe(true);
    expect(env.manager.has(b)).toBe(false);
  });

  test("ManyForge's per-project bucket answers 429 beyond 50 requests in a burst, for that project only", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    // Many client addresses, so Better Auth's per-address limits are not what answers.
    const burst = await Promise.all(
      Array.from({ length: 70 }, (_, i) => send(env, siteHost(a), "/api/auth/get-session", { ip: `192.0.2.${(i % 200) + 1}` })),
    );
    const statuses = burst.map((r) => r.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(50);
    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
    expect(burst.find((r) => r.status === 429)?.headers.get("retry-after")).toBe("1");
    expect((await send(env, siteHost(b), "/api/auth/get-session")).status).toBe(200);
  });

  test("sign-up has its own 5 per minute limit", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const ip = freshIp();
    for (let i = 0; i < 5; i++) expect((await signUp(env, siteHost(a), `u${i}@example.com`, { ip })).status).toBe(200);
    expect((await signUp(env, siteHost(a), "u5@example.com", { ip })).status).toBe(429);
    expect(await emailsIn(a)).toHaveLength(5);
  });

  test("a spoofed X-Forwarded-For from an untrusted peer is ignored; from a trusted proxy it selects the client", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const ip = freshIp();
    const attempt = (xff: string, from = ip) =>
      send(env, siteHost(a), "/api/auth/sign-in/email", {
        method: "POST",
        ip: from,
        body: JSON.stringify({ email: "n@example.com", password: PASSWORD }),
        headers: { "content-type": "application/json", "x-forwarded-for": xff, "x-real-ip": xff, "x-manyforge-client-ip": xff },
      });
    for (let i = 0; i < 3; i++) expect((await attempt(`1.1.1.${i}`)).status).toBe(401);
    expect((await attempt("9.9.9.9")).status).toBe(429); // a fresh spoofed address did not help
    expect(env.seen.every((s) => s.clientIp === ip)).toBe(true);

    // Behind the trusted proxy the forwarded address is the client, and clients are separate.
    const viaProxy = (client: string) => attempt(`6.6.6.6, ${client}`, TRUSTED_PROXY);
    for (let i = 0; i < 3; i++) expect((await viaProxy("203.0.113.50")).status).toBe(401);
    expect((await viaProxy("203.0.113.50")).status).toBe(429);
    expect((await viaProxy("203.0.113.51")).status).toBe(401);
    expect(env.seen.at(-1)?.clientIp).toBe("203.0.113.51");
  });
});

describe("instance lifecycle", () => {
  test("a config_version bump rebuilds the instance and ends the old pool", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const cookie = sessionCookie(await signUp(env, siteHost(a), "life@example.com"));
    expect((await send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie } })).status).toBe(200);
    const before = await connectionsOf(a);
    expect(before.length).toBeGreaterThan(0);
    expect(before.length).toBeLessThanOrEqual(3);

    // Adding a provider bumps config_version.
    const versionBefore = env.store.get(a)?.configVersion as number;
    env.store.upsertProvider({
      projectId: a,
      provider: "github",
      clientId: "client-id-123",
      clientSecretEnc: env.crypto.seal("github-secret-value", { projectId: a, column: providerSecretColumn("github") }),
      keyVersion: env.crypto.keyVersion,
      enabled: true,
    });
    expect(env.store.get(a)?.configVersion).toBe(versionBefore + 1);

    const config = await send(env, siteHost(a), "/api/auth/mf/config");
    expect(config.json).toEqual({ enabled: true, emailPassword: true, providers: ["github"] });
    expect(config.text).not.toContain("secret");
    expect(config.text).not.toContain("client-id-123");
    // The session survives the rebuild (same secret, same database).
    const session = await send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie } });
    expect(session.json.user.email).toBe("life@example.com");
    const after = await eventually(() => connectionsOf(a), (pids) => pids.length > 0 && !pids.some((pid) => before.includes(pid)), "old pool connections to end");
    expect(after.length).toBeLessThanOrEqual(3);

    // The provider now shows up on the site, but not on a preview.
    const p = await openPreview(env, a);
    const previewConfig = await send(env, p.host, "/api/auth/mf/config", { headers: { cookie: p.cookie } });
    expect(previewConfig.json.providers).toEqual([]);
    // The social sign-in redirects to the provider with the site's callback URL.
    const social = await postJson(env, siteHost(a), "/api/auth/sign-in/social", { provider: "github", callbackURL: "/" });
    expect(social.status).toBe(200);
    const target = new URL(social.json.url as string);
    expect(target.host).toBe("github.com");
    expect(target.searchParams.get("redirect_uri")).toBe(`${siteOrigin(a)}/api/auth/callback/github`);
    expect(target.searchParams.get("client_id")).toBe("client-id-123");

    // Removing it rebuilds again.
    expect(env.store.removeProvider(a, "github")).toBe(true);
    expect((await send(env, siteHost(a), "/api/auth/mf/config")).json.providers).toEqual([]);
  });

  test("eviction ends the pool: no connection of the evicted project remains", async () => {
    const env = await makeEnv({ maxInstances: 1 });
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    await signUp(env, siteHost(a), "e@example.com");
    expect((await connectionsOf(a)).length).toBeGreaterThan(0);
    await signUp(env, siteHost(b), "e@example.com");
    expect(env.manager.has(a)).toBe(false);
    await eventually(() => connectionsOf(a), (pids) => pids.length === 0, "A's pool to end");
    expect((await connectionsOf(b)).length).toBeGreaterThan(0);
  });

  test("an idle instance is evicted after the idle limit", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    await send(env, siteHost(a), "/api/auth/get-session");
    expect(env.manager.has(a)).toBe(true);
    expect(await env.manager.sweepIdle()).toBe(0);
    env.clock.now += 11 * 60_000;
    expect(await env.manager.sweepIdle()).toBe(1);
    expect(env.manager.has(a)).toBe(false);
    await eventually(() => connectionsOf(a), (pids) => pids.length === 0, "idle pool to end");
    // Next request rebuilds.
    expect((await send(env, siteHost(a), "/api/auth/get-session")).status).toBe(200);
    expect(env.manager.has(a)).toBe(true);
  });

  test("when every slot is busy a new project gets 503 auth_busy with Retry-After", async () => {
    const env = await makeEnv({ maxInstances: 1 });
    const a = await newProvisionedProject(env);
    const b = await newProvisionedProject(env);
    await signUp(env, siteHost(a), "busy@example.com");
    // Block A's queries (an ACCESS EXCLUSIVE lock on its user table) so a request stays in flight.
    const locker = new Client({ connectionString: (() => { const u = new URL(SUPERUSER_URL as string); u.pathname = `/${deriveProjectNames(a).database}`; return u.toString(); })() });
    await locker.connect();
    try {
      await locker.query("BEGIN");
      await locker.query('LOCK TABLE auth."user" IN ACCESS EXCLUSIVE MODE');
      const held = signIn(env, siteHost(a), "busy@example.com", PASSWORD, { ip: freshIp() });
      await Bun.sleep(400); // it is now waiting on the lock, inside the instance
      const busy = await send(env, siteHost(b), "/api/auth/get-session");
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("2");
      expect(busy.json).toEqual({ error: { code: "auth_busy" } });
      expect(env.manager.has(a)).toBe(true); // A was not evicted under its own request
      await locker.query("ROLLBACK");
      expect((await held).status).toBe(200);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end().catch(() => {});
    }
    // With A idle again, B gets the slot.
    expect((await send(env, siteHost(b), "/api/auth/get-session")).status).toBe(200);
  });

  test("a project that is disabled, not provisioned or failed answers an empty 404 and drops its instance", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const never = new DeploymentStore(env.storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    expect((await send(env, siteHost(never), "/api/auth/get-session")).status).toBe(404);
    expect((await send(env, siteHost(a), "/api/auth/get-session")).status).toBe(200);
    expect(env.manager.has(a)).toBe(true);
    env.store.setEnabled(a, false);
    const off = await send(env, siteHost(a), "/api/auth/get-session");
    expect(off.status).toBe(404);
    expect(off.text).toBe("");
    expect(env.manager.has(a)).toBe(false);
    await eventually(() => connectionsOf(a), (pids) => pids.length === 0, "disabled project's pool to end");
    env.store.setEnabled(a, true);
    expect((await send(env, siteHost(a), "/api/auth/get-session")).status).toBe(200);
  });

  test("concurrent requests never use more than 3 connections, and all succeed", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const cookie = sessionCookie(await signUp(env, siteHost(a), "c@example.com"));
    const replies = await Promise.all(
      Array.from({ length: 12 }, () => send(env, siteHost(a), "/api/auth/get-session", { headers: { cookie } })),
    );
    expect(replies.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect((await connectionsOf(a)).length).toBeLessThanOrEqual(3);
  });

  test("the first concurrent requests for a project share one build", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const replies = await Promise.all(Array.from({ length: 6 }, () => send(env, siteHost(a), "/api/auth/get-session")));
    expect(replies.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(env.manager.size).toBe(1);
  });
});

describe("runtime options and the provisioned schema", () => {
  test("the runtime options need no migration: the schema they imply is already there", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const url = new URL(SUPERUSER_URL as string);
    url.pathname = `/${deriveProjectNames(a).database}`;
    const pool = new Pool({ connectionString: url.toString(), max: 1 });
    try {
      const options = runtimeOptions({
        dialect: new PostgresDialect({ pool }),
        siteOrigin: siteOrigin(a),
        secret: { version: 1, value: "x".repeat(64) },
        providers: [{ provider: "google", clientId: "g", clientSecret: "s" }],
        rateLimitStorage: new ProcessRateLimiter().storageFor(a),
        log: () => {},
      });
      const plan = await getMigrations(options);
      expect(plan.toBeCreated).toEqual([]);
      expect(plan.toBeAdded).toEqual([]);
      expect(plan.schemaProblems).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  test("no secret or connection string reaches the diagnostics, the console or the process streams", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const secrets = [
      env.provisioner.getProjectSecret(a) as string,
      new URL(env.provisioner.getRuntimeConnectionString(a) as string).password,
      PASSWORD,
    ];
    const { output } = await captureOutput(async () => {
      await signUp(env, siteHost(a), "log@example.com");
      await signIn(env, siteHost(a), "log@example.com", "wrong password!");
      await signUp(env, siteHost(a), "log@example.com", { headers: { origin: "https://evil.example" } });
      await send(env, siteHost(a), "/api/auth/error?error=ACCESS_DENIED&error_description=%3Cscript%3E");
      await send(env, siteHost(a), "/api/auth/no-such-endpoint");
    });
    const everything = [...env.logs, ...output].join("\n");
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(everything).not.toContain("postgres://");
    expect(output).toEqual([]); // nothing reached the console at all
  });
});

describe("errors", () => {
  test("a PostgreSQL error is a generic empty 500, logged only as a redacted diagnostic and never to the console", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    expect((await signUp(env, siteHost(a), "err@example.com")).status).toBe(200);
    const runtimeRole = quoteIdentifier(deriveProjectNames(a).runtimeRole);
    await withDb(a, (db) => db.query(`REVOKE SELECT ON auth."user" FROM ${runtimeRole}`));
    try {
      const { result, output } = await captureOutput(() => signIn(env, siteHost(a), "err@example.com", PASSWORD));
      expect(result.status).toBe(500);
      expect(result.text).toBe(""); // no body: no JSON, no stack, no SQL, no table name
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.getSetCookie()).toEqual([]);
      expect(output).toEqual([]); // not a line on the console or the process streams
      // The manager's own diagnostic is the only trace: class and SQLSTATE, nothing else.
      const diagnostics = env.logs.filter((line) => line.includes("auth handler failed"));
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatch(/^manyforge-auth: auth handler failed \(\w+ 42501\)$/);
      expect(env.logs.join("\n")).not.toMatch(/permission denied|"user"|auth\./);
    } finally {
      await withDb(a, (db) => db.query(`GRANT SELECT ON auth."user" TO ${runtimeRole}`));
    }
    // Recovered: the same instance works again, and an API error is still its own response.
    expect((await signIn(env, siteHost(a), "err@example.com", PASSWORD)).status).toBe(200);
    const wrong = await signIn(env, siteHost(a), "err@example.com", "wrong password!");
    expect(wrong.status).toBe(401);
    expect(wrong.json.code).toBe("INVALID_EMAIL_OR_PASSWORD");
  });

  test("a statement timeout is a generic 500 too, and the slot is released", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    expect((await signUp(env, siteHost(a), "slow@example.com")).status).toBe(200);
    const locker = new Client({
      connectionString: (() => {
        const url = new URL(SUPERUSER_URL as string);
        url.pathname = `/${deriveProjectNames(a).database}`;
        return url.toString();
      })(),
    });
    await locker.connect();
    try {
      await locker.query("BEGIN");
      await locker.query('LOCK TABLE auth."user" IN ACCESS EXCLUSIVE MODE');
      const { result, output } = await captureOutput(() => signIn(env, siteHost(a), "slow@example.com", PASSWORD));
      expect(result.status).toBe(500);
      expect(result.text).toBe("");
      expect(output).toEqual([]);
      expect(env.logs.some((line) => /auth handler failed \(\w+ 57014\)/.test(line))).toBe(true);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end().catch(() => {});
    }
    expect((await signIn(env, siteHost(a), "slow@example.com", PASSWORD)).status).toBe(200);
  }, 30_000);

  test("API errors keep their own status and body (not turned into 500s by the error settings)", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const { result, output } = await captureOutput(async () => ({
      badOrigin: await signUp(env, siteHost(a), "o@example.com", { headers: { origin: "https://evil.example" } }),
      shortPassword: await postJson(env, siteHost(a), "/api/auth/sign-up/email", { email: "s@example.com", password: "x", name: "S" }),
      notFound: await send(env, siteHost(a), "/api/auth/no-such-endpoint"),
      unauthenticated: await send(env, siteHost(a), "/api/auth/list-sessions"),
    }));
    expect(result.badOrigin.status).toBe(403);
    expect(result.shortPassword.status).toBe(400);
    expect(result.notFound.status).toBe(404);
    expect(result.unauthenticated.status).toBe(401);
    expect(output).toEqual([]);
  });
});

describe("NODE_ENV independence", () => {
  const FIXTURE = join(import.meta.dir, "node-env.fixture.ts");

  async function runFixture(
    nodeEnv: string | undefined,
    project: { connection: string; origin: string; secret: string; email: string },
  ) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      FIXTURE_CONNECTION: project.connection,
      FIXTURE_ORIGIN: project.origin,
      FIXTURE_SECRET: project.secret,
      FIXTURE_EMAIL: project.email,
    };
    if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
    const child = Bun.spawn(["bun", "run", FIXTURE], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`fixture failed under NODE_ENV=${nodeEnv}: ${err}`);
    expect(err).toBe(""); // no console output under any NODE_ENV
    return JSON.parse(out) as Record<string, unknown>;
  }

  test("error page, origin check, secure cookies and rate limits behave the same under every NODE_ENV", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const results: Record<string, Record<string, unknown>> = {};
    for (const nodeEnv of ["test", "production", "development", "staging", undefined]) {
      results[String(nodeEnv)] = await runFixture(nodeEnv, {
        connection: env.provisioner.getRuntimeConnectionString(a) as string,
        origin: siteOrigin(a),
        secret: env.provisioner.getProjectSecret(a) as string,
        email: `${String(nodeEnv)}@example.com`,
      });
    }
    const expected = {
      // The production behaviour of /api/auth/error: a redirect, never an HTML page.
      errorPage: { status: 302, location: "/?error=ACCESS_DENIED&error_description=x", contentType: null },
      hostileOrigin: 403,
      signUp: { status: 200, cookies: ["__Host-mf_auth.session_token"] },
      signIns: [401, 401, 401, 429],
    };
    for (const [name, result] of Object.entries(results)) {
      expect({ name, result }).toEqual({ name, result: expected });
    }
  }, 60_000);
});

describe("per-client limits", () => {
  test("one client cannot drain a project's allowance: it is limited at 10 req/s and the project keeps its tokens for others", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const noisy = "192.0.2.77";
    const flood = await Promise.all(Array.from({ length: 200 }, () => send(env, siteHost(a), "/api/auth/get-session", { ip: noisy })));
    const statuses = flood.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(190);
    expect(flood.find((r) => r.status === 429)?.headers.get("retry-after")).toBe("1");
    // Other clients of the same project still have (nearly) the whole project allowance: 40 left of 50.
    const others = await Promise.all(
      Array.from({ length: 40 }, (_, i) => send(env, siteHost(a), "/api/auth/get-session", { ip: `192.0.2.${100 + i}` })),
    );
    expect(others.map((r) => r.status)).toEqual(Array(40).fill(200));
    // Another project is untouched, and the same address on it has its own bucket.
    const b = await newProvisionedProject(env);
    expect((await send(env, siteHost(b), "/api/auth/get-session", { ip: noisy })).status).toBe(200);
  });

  test("behind a trusted proxy the forwarded client, not the proxy, is what is limited", async () => {
    const env = await makeEnv();
    const a = await newProvisionedProject(env);
    const viaProxy = (client: string) =>
      send(env, siteHost(a), "/api/auth/get-session", { ip: TRUSTED_PROXY, headers: { "x-forwarded-for": client } });
    const first = await Promise.all(Array.from({ length: 15 }, () => viaProxy("203.0.113.200")));
    expect(first.filter((r) => r.status === 200)).toHaveLength(10);
    expect((await viaProxy("203.0.113.201")).status).toBe(200);
  });
});

describe("connection capacity", () => {
  test("reads the server's reservations and compares what is available with the requirement", async () => {
    const capacity = await verifyConnectionCapacity(ADMIN_URL as string);
    expect(capacity.available).toBe(capacity.maxConnections - capacity.superuserReserved - capacity.reserved);
    expect(capacity.available).toBeGreaterThanOrEqual(MIN_AVAILABLE_CONNECTIONS);
    // The disposable server runs with PostgreSQL's defaults (100, 3, 0).
    expect(capacity).toEqual({ maxConnections: 100, superuserReserved: 3, reserved: 0, available: 97 });
    expect(requiredMaxConnections(capacity)).toBeLessThanOrEqual(capacity.maxConnections);

    // One more than is available is refused, and the error carries the numbers.
    const error = await verifyConnectionCapacity(ADMIN_URL as string, capacity.available + 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthCapacityError);
    expect((error as AuthCapacityError).capacity).toEqual(capacity);
    expect((error as AuthCapacityError).requiredAvailable).toBe(capacity.available + 1);
    expect((error as Error).message).toContain("superuser_reserved_connections 3");
    expect((error as Error).message).not.toContain("postgres://");
  });
});
