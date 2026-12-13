/**
 * End-to-end tests of `@manyforge/auth` against the real in-process server (gateway, instance
 * manager, Better Auth) on a real, disposable PostgreSQL. The client's `fetch` is a shim that
 * behaves like a browser page on one site host (relative URLs, a cookie jar, an `Origin` header
 * on non-GET requests) and routes into `server.fetch`. Run with `bun run test:pg`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore } from "@manyforge/artifacts";
import {
  AuthInstanceManager,
  AuthProvisioner,
  createAuthCrypto,
  providerSecretColumn,
  type AuthCrypto,
} from "@manyforge/auth-service";
import { projectSiteLabel, type PeerInfo } from "@manyforge/gateway";
import { createServer, type Server } from "@manyforge/server";
import { DeploymentStore, ProjectAuthStore, openStorage, type Storage } from "@manyforge/storage";
import { createAuth, type AuthSession, type ManyForgeAuth } from "../index";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
if (ADMIN_URL === undefined || process.env.MANYFORGE_TEST_PG_SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

const MGMT = "manage.forge.example";
const PREVIEW_BASE = "forge-previews.example";
const SITE_BASE = "forge-sites.example";
const SESSION_COOKIE = "__Secure-mf_auth.session_token";
const PASSWORD = "correct horse battery";

type Env = {
  readonly server: Server;
  readonly storage: Storage;
  readonly store: ProjectAuthStore;
  readonly crypto: AuthCrypto;
  readonly provisioner: AuthProvisioner;
  readonly manager: AuthInstanceManager;
  readonly workDir: string;
};

let envs: Env[] = [];
let ipCounter = 0;
/** A distinct client address per browser so rate limits of one test never leak into another. */
const freshIp = () => `203.0.113.${(ipCounter++ % 250) + 1}`;

async function makeEnv(): Promise<Env> {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-auth-client-e2e-")));
  await chmod(workDir, 0o700);
  const storeRoot = join(workDir, "store");
  await mkdir(storeRoot, { mode: 0o700 });
  const artifacts = await openArtifactStore({
    root: storeRoot,
    limits: { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 },
  });
  const storage = openStorage(":memory:");
  const store = new ProjectAuthStore(storage.db);
  const crypto = createAuthCrypto({ masterKey: randomBytes(32) });
  const provisioner = new AuthProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, crypto });
  const manager = new AuthInstanceManager({
    store,
    provisioner,
    crypto,
    siteOrigin: (id) => {
      const label = projectSiteLabel(id);
      return label === undefined ? undefined : `https://${label}.${SITE_BASE}`;
    },
    onLog: () => {},
  });
  const server = createServer({
    config: {
      mode: "static-artifact-only",
      managementHost: MGMT,
      previewBaseDomain: PREVIEW_BASE,
      siteBaseDomain: SITE_BASE,
      previewSecret: new Uint8Array(32).fill(9),
    },
    storage,
    artifacts,
    auth: manager,
    trustedProxies: [],
    // The first-peer diagnostic is covered by its own tests; here it would only be console noise.
    observePeer: () => undefined,
  });
  const env: Env = { server, storage, store, crypto, provisioner, manager, workDir };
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

async function newProvisionedProject(env: Env): Promise<string> {
  const id = new DeploymentStore(env.storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  const result = await env.provisioner.ensureProvisioned(id);
  if (!result.ok) throw new Error(`provisioning failed: ${JSON.stringify(result.error)}`);
  return id;
}

const siteHost = (id: string) => `${projectSiteLabel(id)}.${SITE_BASE}`;

type Browser = {
  readonly auth: ManyForgeAuth;
  readonly jar: Map<string, string>;
  /** Every request the client made: method, path and the `credentials` it asked for. */
  readonly requests: { method: string; path: string; credentials: string | undefined }[];
};

/**
 * One browser tab on `host`: the client under test with a `fetch` that resolves relative URLs
 * against the page's origin, keeps a cookie jar and sends `Origin` like a browser does for
 * non-GET requests, then hands the request to the in-process server.
 */
function openPage(env: Env, host: string, options: { ip?: string; credentials?: "same-origin" | "include" | "omit" } = {}): Browser {
  const jar = new Map<string, string>();
  const requests: Browser["requests"] = [];
  const address = options.ip ?? freshIp();
  const peer: PeerInfo = { requestIP: () => ({ address }) };
  const shim = (async (input: unknown, init: RequestInit = {}) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (!raw.startsWith("/")) throw new Error(`the client must request a relative URL, got ${raw}`);
    const url = new URL(raw, `https://${host}`);
    const method = (init.method ?? "GET").toUpperCase();
    requests.push({ method, path: url.pathname, credentials: init.credentials });
    const headers = new Headers(init.headers);
    if (method !== "GET" && method !== "HEAD") headers.set("origin", `https://${host}`);
    if (init.credentials !== "omit" && jar.size > 0) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await env.server.fetch(
      new Request(url.href, { method, headers, ...(init.body !== undefined && init.body !== null ? { body: init.body } : {}), ...(init.signal ? { signal: init.signal } : {}) }),
      peer,
    );
    if (init.credentials !== "omit") {
      for (const line of response.headers.getSetCookie()) {
        const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
        const eq = pair.indexOf("=");
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        const maxAge = attributes.find((a) => a.toLowerCase().startsWith("max-age="));
        if (value === "" || (maxAge !== undefined && Number(maxAge.slice(8)) <= 0)) jar.delete(name);
        else jar.set(name, value);
      }
    }
    return response;
  }) as unknown as typeof fetch;
  return { auth: createAuth({ fetch: shim, ...(options.credentials !== undefined ? { credentials: options.credentials } : {}) }), jar, requests };
}

const user = { email: "ada@example.com", password: PASSWORD, name: "Ada Lovelace" };

describe("sign up, session, sign out", () => {
  test("sign up signs in; getSession returns the user; sign out ends it; the session is null afterwards", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const page = openPage(env, siteHost(project));

    // Before anything: nobody is signed in, and that is a result, not an error.
    expect(await page.auth.getSession()).toEqual({ data: null, error: null });

    const signedUp = await page.auth.signUp(user);
    expect(signedUp.error).toBeNull();
    expect(signedUp.data?.user).toMatchObject({ email: "ada@example.com", name: "Ada Lovelace", emailVerified: false, image: null });
    // The browser holds only the HttpOnly session cookie; the client never sees a token.
    expect([...page.jar.keys()]).toContain(SESSION_COOKIE);
    expect(JSON.stringify(signedUp)).not.toContain(page.jar.get(SESSION_COOKIE) as string);

    const session = await page.auth.getSession();
    expect(session.error).toBeNull();
    expect(session.data?.user.id).toBe(signedUp.data?.user.id as string);
    expect(session.data?.user.email).toBe("ada@example.com");
    expect(Number.isNaN(Date.parse(session.data?.session.expiresAt as string))).toBe(false);
    expect(Date.parse(session.data?.session.expiresAt as string)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(session)).not.toContain(page.jar.get(SESSION_COOKIE) as string);
    expect(Object.keys(session.data?.session ?? {}).sort()).toEqual(["expiresAt", "id"]);

    expect(await page.auth.signOut()).toEqual({ data: { success: true }, error: null });
    expect(page.jar.has(SESSION_COOKIE)).toBe(false);
    expect(await page.auth.getSession()).toEqual({ data: null, error: null });

    // Same-origin by default, on every request, and only ever /api/auth.
    expect(page.requests.length).toBeGreaterThan(4);
    for (const request of page.requests) {
      expect(request.credentials).toBe("same-origin");
      expect(request.path.startsWith("/api/auth/")).toBe(true);
    }

    // The account lives on: signing in again works and is the same user.
    const again = await page.auth.signIn({ email: user.email, password: user.password });
    expect(again.data?.user.id).toBe(signedUp.data?.user.id as string);
  });

  test("a second tab (its own cookie jar) is not signed in; credentials: omit never sends or stores cookies", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const first = openPage(env, siteHost(project));
    await first.auth.signUp(user);
    expect((await first.auth.getSession()).data).not.toBeNull();
    expect(await openPage(env, siteHost(project)).auth.getSession()).toEqual({ data: null, error: null });

    const anonymous = openPage(env, siteHost(project), { credentials: "omit" });
    expect((await anonymous.auth.signIn({ email: user.email, password: user.password })).error).toBeNull();
    expect(anonymous.jar.size).toBe(0);
    expect(await anonymous.auth.getSession()).toEqual({ data: null, error: null });
    expect(anonymous.requests.every((r) => r.credentials === "omit")).toBe(true);
  });
});

describe("typed errors, never a throw", () => {
  test("wrong password, unknown user, duplicate email, bad input and rate limit", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const page = openPage(env, siteHost(project));
    expect((await page.auth.signUp(user)).error).toBeNull();
    await page.auth.signOut();

    const wrong = await page.auth.signIn({ email: user.email, password: "wrong password!" });
    expect(wrong).toEqual({ data: null, error: { code: "invalid_credentials", status: 401 } });
    expect(page.jar.has(SESSION_COOKIE)).toBe(false);
    const unknown = await page.auth.signIn({ email: "nobody@example.com", password: PASSWORD });
    expect(unknown).toEqual({ data: null, error: { code: "invalid_credentials", status: 401 } });

    const duplicate = await page.auth.signUp(user);
    expect(duplicate.data).toBeNull();
    expect(duplicate.error?.code).toBe("email_taken");
    const weak = await page.auth.signUp({ email: "weak@example.com", password: "x", name: "W" });
    expect(weak).toEqual({ data: null, error: { code: "weak_password", status: 400 } });
    const badEmail = await page.auth.signUp({ email: "not-an-email", password: PASSWORD, name: "B" });
    // Better Auth validates the address in the request schema (VALIDATION_ERROR), before its own INVALID_EMAIL check.
    expect(badEmail).toEqual({ data: null, error: { code: "invalid_request", status: 400 } });

    // Sign-in is limited to 3 per 10 s per address and path. Two attempts are spent above, so the
    // third still answers 401 and the fourth is limited. That response has no Better Auth code and
    // is recognized by its status.
    expect((await page.auth.signIn({ email: user.email, password: "wrong password!" })).error?.status).toBe(401);
    expect(await page.auth.signIn({ email: user.email, password: "wrong password!" })).toEqual({
      data: null,
      error: { code: "rate_limited", status: 429 },
    });
  });

  test("auth that is disabled or never enabled is `unavailable`; a stopped server is `network`", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const page = openPage(env, siteHost(project));
    expect((await page.auth.getConfig()).error).toBeNull();

    env.store.setEnabled(project, false);
    for (const result of [await page.auth.getSession(), await page.auth.getConfig(), await page.auth.signIn({ email: user.email, password: PASSWORD })]) {
      expect(result).toEqual({ data: null, error: { code: "unavailable", status: 404 } });
    }
    env.store.setEnabled(project, true);
    expect((await page.auth.getSession()).error).toBeNull();

    // A project that never had auth enabled looks the same.
    const never = new DeploymentStore(env.storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    expect((await openPage(env, siteHost(never)).auth.getConfig()).error).toEqual({ code: "unavailable", status: 404 });

    // The transport itself failing (offline) is not an HTTP error: status 0.
    const offline = createAuth({ fetch: (async () => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch });
    expect(await offline.getSession()).toEqual({ data: null, error: { code: "network", status: 0 } });
  });
});

describe("getConfig and social sign-in", () => {
  test("lists the enabled providers, and signInWith reaches the provider only when it is enabled", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const page = openPage(env, siteHost(project));

    expect(await page.auth.getConfig()).toEqual({ data: { enabled: true, emailPassword: true, providers: [] }, error: null });
    const before = await page.auth.signInWith("github", { callbackURL: "/welcome" });
    expect(before.data).toBeNull();
    expect(before.error?.code).toBe("provider_unavailable");

    env.store.upsertProvider({
      projectId: project,
      provider: "github",
      clientId: "client-id-123",
      clientSecretEnc: env.crypto.seal("github-secret-value", { projectId: project, column: providerSecretColumn("github") }),
      keyVersion: env.crypto.keyVersion,
      enabled: true,
    });
    const config = await page.auth.getConfig();
    expect(config).toEqual({ data: { enabled: true, emailPassword: true, providers: ["github"] }, error: null });
    expect(JSON.stringify(config)).not.toContain("client-id-123");

    const social = await page.auth.signInWith("github", { callbackURL: "/welcome" });
    expect(social.error).toBeNull();
    const target = new URL(social.data?.url as string);
    expect(target.host).toBe("github.com");
    expect(target.searchParams.get("redirect_uri")).toBe(`https://${siteHost(project)}/api/auth/callback/github`);
    // Google is still not enabled.
    expect((await page.auth.signInWith("google", { callbackURL: "/" })).error?.code).toBe("provider_unavailable");
  });
});

describe("onSessionChange", () => {
  test("fires on sign-in and sign-out, carries the session, and stops after unsubscribe", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const page = openPage(env, siteHost(project));
    await page.auth.signUp(user);
    await page.auth.signOut();

    const seen: (AuthSession | null)[] = [];
    const stop = page.auth.onSessionChange((session) => seen.push(session));
    try {
      // Subscribing alone calls nothing.
      expect(seen).toEqual([]);

      await page.auth.signIn({ email: user.email, password: user.password });
      expect(seen.at(-1)?.user.email).toBe("ada@example.com");
      const afterSignIn = seen.length;
      expect(afterSignIn).toBeGreaterThanOrEqual(1);

      await page.auth.signOut();
      expect(seen.at(-1)).toBeNull();
      expect(seen.length).toBe(afterSignIn + 1);

      // Better Auth's own refetches (it re-reads the session after each sign-in/out) change nothing.
      await Bun.sleep(100);
      expect(seen.length).toBe(afterSignIn + 1);
      expect(seen.map((s) => (s === null ? null : s.user.email))).toEqual(
        afterSignIn === 1 ? ["ada@example.com", null] : [...Array(afterSignIn).fill("ada@example.com"), null],
      );
    } finally {
      stop();
    }

    const countAtStop = seen.length;
    await page.auth.signIn({ email: user.email, password: user.password });
    await Bun.sleep(50);
    expect(seen.length).toBe(countAtStop);
  });

  test("two listeners both fire; unsubscribing one leaves the other", async () => {
    const env = await makeEnv();
    const project = await newProvisionedProject(env);
    const page = openPage(env, siteHost(project));
    const a: (AuthSession | null)[] = [];
    const b: (AuthSession | null)[] = [];
    const stopA = page.auth.onSessionChange((s) => a.push(s));
    const stopB = page.auth.onSessionChange((s) => b.push(s));
    try {
      await page.auth.signUp(user);
      expect(a.at(-1)?.user.email).toBe("ada@example.com");
      expect(b.at(-1)?.user.email).toBe("ada@example.com");
      stopA();
      const aCount = a.length;
      await page.auth.signOut();
      expect(b.at(-1)).toBeNull();
      expect(a.length).toBe(aCount);
    } finally {
      stopA();
      stopB();
    }
    await Bun.sleep(50);
  });
});
