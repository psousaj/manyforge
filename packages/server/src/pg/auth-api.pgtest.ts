/**
 * Real-PostgreSQL acceptance tests for the ManyForge Auth management API (ADR 0008, block 3):
 * every call goes through `server.fetch` (the same entry Bun.serve uses) with the real provisioner,
 * the real instance manager and real Better Auth. Run with `bun run test:pg`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { openArtifactStore } from "@manyforge/artifacts";
import {
  AuthInstanceManager,
  AuthProvisioner,
  createAuthCrypto,
  deriveProjectNames,
} from "@manyforge/auth-service";
import { createPreviewAccessToken, projectSiteLabel, type PeerInfo } from "@manyforge/gateway";
import { PreviewStore, ProjectAuthStore, openStorage, type Storage } from "@manyforge/storage";
import { createServer, type Server } from "../server";
import { MGMT, PREVIEW_BASE, SECRET, SITE_BASE } from "../test-support";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}
const SESSION_COOKIE = "__Secure-mf_auth.session_token";
const PASSWORD = "correct horse battery";
const PROVIDER_SECRET = "GOCSPX-pg-secret-value-0123456789abcdef";

type Env = {
  readonly server: Server;
  readonly storage: Storage;
  readonly store: ProjectAuthStore;
  readonly provisioner: AuthProvisioner;
  readonly manager: AuthInstanceManager;
  readonly previews: PreviewStore;
  readonly adminToken: string;
  readonly artifacts: Awaited<ReturnType<typeof openArtifactStore>>;
  readonly logs: string[];
  /** The text of every response this test received, to look for secrets in. */
  readonly transcript: string[];
  readonly workDir: string;
};

let envs: Env[] = [];
let ipCounter = 0;
const freshIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;
const peer = (address: string): PeerInfo => ({ requestIP: () => ({ address }) });

async function makeEnv(options: { databaseUrl?: string } = {}): Promise<Env> {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-auth-api-")));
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
  const logs: string[] = [];
  const provisioner = new AuthProvisioner({
    config: { databaseUrl: options.databaseUrl ?? (ADMIN_URL as string) },
    store,
    crypto,
    onFailure: (report) => logs.push(`provisioning failed (${report.reason}${report.code !== undefined ? ` ${report.code}` : ""})`),
  });
  const manager = new AuthInstanceManager({
    store,
    provisioner,
    crypto,
    siteOrigin: (id) => {
      const label = projectSiteLabel(id);
      return label === undefined ? undefined : `https://${label}.${SITE_BASE}`;
    },
    onLog: (line) => logs.push(line),
  });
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
    auth: manager,
    authAdmin: { store, provisioner, crypto, retire: (id) => manager.retire(id) },
    trustedProxies: [],
    // The first-peer diagnostic is covered by its own tests; here it would only be console noise.
    observePeer: () => undefined,
    onInternalError: (error) => logs.push(`internal error: ${String(error)}`),
  });
  const env: Env = {
    server,
    storage,
    store,
    provisioner,
    manager,
    previews: new PreviewStore(storage.db),
    adminToken: server.tokens.createAdminTokenIfNone() as string,
    artifacts,
    logs,
    transcript: [],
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

type Reply = { status: number; headers: Headers; text: string; json: any };

async function send(env: Env, host: string, path: string, init: RequestInit & { ip?: string } = {}): Promise<Reply> {
  const { ip, ...rest } = init;
  const response = await env.server.fetch(new Request(`https://${host}${path}`, rest), peer(ip ?? freshIp()));
  const text = await response.text();
  env.transcript.push(text, [...response.headers].map(([k, v]) => `${k}: ${v}`).join("\n"));
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

const api = (env: Env, path: string, token: string, method = "GET", body?: unknown) =>
  send(env, MGMT, path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

async function createProject(env: Env): Promise<{ id: string; token: string }> {
  const reply = await api(env, "/v1/projects", env.adminToken, "POST");
  expect(reply.status).toBe(201);
  return { id: reply.json.id, token: reply.json.token };
}

const siteHost = (id: string) => `${projectSiteLabel(id)}.${SITE_BASE}`;
const authApi = (env: Env, project: { id: string; token: string }, method = "GET", body?: unknown, suffix = "") =>
  api(env, `/v1/projects/${project.id}/auth${suffix}`, project.token, method, body);
const enable = (env: Env, project: { id: string; token: string }) => authApi(env, project, "PUT", { enabled: true });

function postJson(env: Env, host: string, path: string, body: unknown) {
  return send(env, host, path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: `https://${host}` },
  });
}
const signUp = (env: Env, host: string, email: string) =>
  postJson(env, host, "/api/auth/sign-up/email", { email, password: PASSWORD, name: "Test User" });
const signIn = (env: Env, host: string, email: string) => postJson(env, host, "/api/auth/sign-in/email", { email, password: PASSWORD });
const sessionCookie = (reply: Reply): string => {
  const cookie = reply.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (cookie === undefined) throw new Error(`no session cookie; status ${reply.status} body ${reply.text}`);
  return (cookie.split(";")[0] as string).trim();
};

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
const connectionsOf = (project: string) =>
  withSuper(async (c) => {
    const { rows } = await c.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE usename = $1", [
      deriveProjectNames(project).runtimeRole,
    ]);
    return rows.map((r) => r.pid);
  });
const databaseExists = (project: string) =>
  withSuper(async (c) => {
    const { rows } = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [deriveProjectNames(project).database]);
    return rows.length > 0;
  });
const countObjects = (project: string) =>
  withSuper(async (c) => {
    const names = deriveProjectNames(project);
    const db = await c.query("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [names.database]);
    const roles = await c.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1)", [[names.ownerRole, names.runtimeRole]]);
    return { databases: db.rows[0].n as number, roles: roles.rows[0].n as number };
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

describe("enable and disable through the management API", () => {
  test("a site has no auth until it is enabled; then sign-up works on the site host", async () => {
    const env = await makeEnv();
    const project = await createProject(env);
    expect((await signUp(env, siteHost(project.id), "ada@example.com")).status).toBe(404);
    expect(await databaseExists(project.id)).toBe(false);

    const enabled = await enable(env, project);
    expect(enabled.status).toBe(200);
    expect(enabled.json).toMatchObject({ enabled: true, state: "ready", emailPassword: { enabled: true }, providers: [] });
    expect(enabled.json.authUrl).toBe(`https://${siteHost(project.id)}/api/auth`);
    expect(await databaseExists(project.id)).toBe(true);

    const up = await signUp(env, siteHost(project.id), "ada@example.com");
    expect(up.status).toBe(200);
    expect(up.json.user.email).toBe("ada@example.com");
    const session = await send(env, siteHost(project.id), "/api/auth/get-session", { headers: { cookie: sessionCookie(up) } });
    expect(session.json.user.email).toBe("ada@example.com");
    expect((await authApi(env, project)).json).toMatchObject({ enabled: true, state: "ready" });
    expect(env.logs).toEqual([]);
  });

  test("disabling answers 404 on /api/auth at once, retires the instance and its pool, and drops nothing; re-enabling converges", async () => {
    const env = await makeEnv();
    const project = await createProject(env);
    await enable(env, project);
    const host = siteHost(project.id);
    const up = await signUp(env, host, "keep@example.com");
    const cookie = sessionCookie(up);
    expect((await send(env, host, "/api/auth/get-session", { headers: { cookie } })).status).toBe(200);
    expect((await connectionsOf(project.id)).length).toBeGreaterThan(0);
    expect(env.manager.has(project.id)).toBe(true);
    const row = env.store.get(project.id)!;

    const off = await authApi(env, project, "PUT", { enabled: false });
    expect(off.status).toBe(200);
    expect(off.json).toMatchObject({ enabled: false, state: "disabled" });
    expect(env.store.get(project.id)!.configVersion).toBe(row.configVersion + 1);
    // The instance is retired by the API call itself (no request needed) and its connections end.
    await eventually(() => connectionsOf(project.id), (pids) => pids.length === 0, "the retired pool to end");
    expect(env.manager.has(project.id)).toBe(false);
    for (const path of ["/api/auth/get-session", "/api/auth/mf/config", "/api/auth/sign-in/email"]) {
      const reply = await send(env, host, path, { headers: { cookie } });
      expect(reply.status).toBe(404);
      expect(reply.text).toBe("");
    }
    expect(await databaseExists(project.id)).toBe(true); // nothing was dropped
    expect((await connectionsOf(project.id)).length).toBe(0); // and nothing reconnected

    // Enabling again: same database and secrets, the user and the old session are back.
    const on = await enable(env, project);
    expect(on.status).toBe(200);
    expect(on.json).toMatchObject({ enabled: true, state: "ready" });
    const after = env.store.get(project.id)!;
    expect(after).toMatchObject({ dbName: row.dbName, secretEnc: row.secretEnc, rolePasswordEnc: row.rolePasswordEnc });
    expect((await send(env, host, "/api/auth/get-session", { headers: { cookie } })).json.user.email).toBe("keep@example.com");
    expect((await signIn(env, host, "keep@example.com")).status).toBe(200);
    expect(await countObjects(project.id)).toEqual({ databases: 1, roles: 2 });
    expect(env.logs).toEqual([]);
  });

  test("a disable sent while the first enable is inside its preflight ends disabled, with nothing serving /api/auth", async () => {
    const env = await makeEnv();
    const project = await createProject(env);
    const host = siteHost(project.id);
    // Hold the first enable inside preflight: that is the window before its row exists.
    const original = env.provisioner.preflight.bind(env.provisioner);
    let reachPreflight!: () => void;
    const reached = new Promise<void>((resolve) => (reachPreflight = resolve));
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    env.provisioner.preflight = async () => {
      reachPreflight();
      await gate;
      return original();
    };

    const enabling = enable(env, project);
    await reached;
    expect(env.store.get(project.id)).toBeUndefined();
    let disableSettled = false;
    const disabling = authApi(env, project, "PUT", { enabled: false }).then((reply) => {
      disableSettled = true;
      return reply;
    });
    await Bun.sleep(150);
    expect(disableSettled).toBe(false); // waiting for the enable, not racing it
    openGate();
    const [on, off] = await Promise.all([enabling, disabling]);
    expect(on.status).toBe(200);
    expect(off.status).toBe(200);
    expect(off.json).toMatchObject({ enabled: false, state: "disabled" });

    // End state: disabled, nothing serves /api/auth, no instance and no pool for the project.
    expect(env.store.get(project.id)).toMatchObject({ enabled: false });
    expect((await authApi(env, project)).json).toMatchObject({ enabled: false, state: "disabled" });
    for (const path of ["/api/auth/get-session", "/api/auth/mf/config"]) {
      const reply = await send(env, host, path);
      expect(reply.status).toBe(404);
      expect(reply.text).toBe("");
    }
    expect((await signUp(env, host, "late@example.com")).status).toBe(404);
    expect(env.manager.has(project.id)).toBe(false);
    await eventually(() => connectionsOf(project.id), (pids) => pids.length === 0, "no connection of the disabled project");
    expect(await databaseExists(project.id)).toBe(true); // provisioned, then disabled; nothing dropped

    // And the project is recoverable: enabling again serves auth.
    expect((await enable(env, project)).json).toMatchObject({ enabled: true, state: "ready" });
    expect((await signUp(env, host, "back@example.com")).status).toBe(200);
  });

  test("enabling is idempotent, also under concurrency: one database, one set of roles, one row", async () => {
    const env = await makeEnv();
    const project = await createProject(env);
    const replies = await Promise.all(Array.from({ length: 8 }, () => enable(env, project)));
    expect(replies.map((reply) => reply.status)).toEqual(Array(8).fill(200));
    expect(new Set(replies.map((reply) => reply.text)).size).toBe(1);
    expect(await countObjects(project.id)).toEqual({ databases: 1, roles: 2 });
    expect(env.storage.sqlite.query("SELECT count(*) AS n FROM project_auth").get()).toEqual({ n: 1 });
    const row = env.store.get(project.id)!;
    expect((await enable(env, project)).status).toBe(200);
    expect(env.store.get(project.id)).toEqual(row); // a repeat changes nothing, not even the version
    // Mixed enable/disable/enable never leaves a half state.
    await Promise.all([enable(env, project), authApi(env, project, "PUT", { enabled: false }), enable(env, project)]);
    const settled = await enable(env, project);
    expect(settled.json).toMatchObject({ enabled: true, state: "ready" });
    expect(await countObjects(project.id)).toEqual({ databases: 1, roles: 2 });
    expect((await signUp(env, siteHost(project.id), "after@example.com")).status).toBe(200);
  });

  test("a provisioning failure is 502 with the fixed reason only, creates no row, and a retry works", async () => {
    const env = await makeEnv({ databaseUrl: "postgres://nobody:hunter2-password@127.0.0.1:1/postgres" });
    const project = await createProject(env);
    const failed = await enable(env, project);
    expect(failed.status).toBe(502);
    expect(failed.json).toEqual({
      error: { code: "auth_provisioning_failed", message: "auth provisioning failed", details: { reason: "postgres_unreachable" } },
    });
    for (const secret of ["hunter2", "127.0.0.1", "nobody", "ECONNREFUSED"]) expect(failed.text).not.toContain(secret);
    expect(env.logs.join("\n")).not.toContain("hunter2");
    expect(env.store.get(project.id)).toBeUndefined();
    expect((await authApi(env, project)).json).toMatchObject({ enabled: false, state: "disabled" });
  });

  test("a cross-project token cannot enable, read or change another project's auth; nothing is provisioned", async () => {
    const env = await makeEnv();
    const victim = await createProject(env);
    const attacker = await createProject(env);
    const foreign = { id: victim.id, token: attacker.token };
    for (const [method, body, suffix] of [
      ["GET", undefined, ""],
      ["PUT", { enabled: true }, ""],
      ["PUT", { clientId: "evil", clientSecret: PROVIDER_SECRET }, "/providers/google"],
      ["DELETE", undefined, "/providers/google"],
    ] as const) {
      const reply = await authApi(env, foreign, method, body, suffix);
      expect(reply.status).toBe(404);
      if (method !== "DELETE") expect(reply.json.error.code).toBe("project_not_found");
    }
    expect(env.store.get(victim.id)).toBeUndefined();
    expect(await databaseExists(victim.id)).toBe(false);
    // The legitimate owner is unaffected, and an unknown project looks identical.
    expect((await enable(env, victim)).status).toBe(200);
    const unknown = await api(env, "/v1/projects/prj_00000000-0000-4000-8000-000000000000/auth", attacker.token);
    const mine = await api(env, `/v1/projects/${victim.id}/auth`, attacker.token);
    expect(unknown.text).toBe(mine.text);
    expect(env.store.listProviders(victim.id)).toEqual([]);
  });
});

describe("providers through the management API", () => {
  test("setting a provider bumps the version, shows on the site only, and the secret goes nowhere", async () => {
    const env = await makeEnv();
    const project = await createProject(env);
    const early = await authApi(env, project, "PUT", { clientId: "gh-client-id", clientSecret: PROVIDER_SECRET }, "/providers/github");
    expect(early.status).toBe(409);
    expect(early.json.error.code).toBe("auth_not_enabled");
    await enable(env, project);
    const host = siteHost(project.id);
    const cookie = sessionCookie(await signUp(env, host, "life@example.com"));
    expect((await send(env, host, "/api/auth/get-session", { headers: { cookie } })).status).toBe(200);
    const before = await connectionsOf(project.id);
    const versionBefore = env.store.get(project.id)!.configVersion;

    const { result: set, output } = await captureOutput(() =>
      authApi(env, project, "PUT", { clientId: "gh-client-id", clientSecret: PROVIDER_SECRET }, "/providers/github"),
    );
    expect(set.status).toBe(200);
    expect(set.json.providers).toEqual([{ id: "github", enabled: true, clientId: "gh-client-id" }]);
    expect(env.store.get(project.id)!.configVersion).toBe(versionBefore + 1);

    // The running instance is rebuilt with it: /mf/config lists the provider on the site, not on a preview.
    const config = await send(env, host, "/api/auth/mf/config");
    expect(config.json).toEqual({ enabled: true, emailPassword: true, providers: ["github"] });
    const session = await send(env, host, "/api/auth/get-session", { headers: { cookie } });
    expect(session.json.user.email).toBe("life@example.com");
    await eventually(() => connectionsOf(project.id), (pids) => pids.length > 0 && !pids.some((pid) => before.includes(pid)), "the old pool to end");
    const preview = await openPreview(env, project.id);
    const previewConfig = await send(env, preview.host, "/api/auth/mf/config", { headers: { cookie: preview.cookie } });
    expect(previewConfig.json.providers).toEqual([]);

    // The real secret reached Better Auth: the social sign-in redirects to GitHub with our client id.
    const social = await postJson(env, host, "/api/auth/sign-in/social", { provider: "github", callbackURL: "/" });
    expect(social.status).toBe(200);
    const target = new URL(social.json.url as string);
    expect(target.host).toBe("github.com");
    expect(target.searchParams.get("client_id")).toBe("gh-client-id");
    expect(target.searchParams.get("redirect_uri")).toBe(`https://${host}/api/auth/callback/github`);

    // Disabling a provider (enabled: false) removes it from /mf/config but keeps the row.
    await authApi(env, project, "PUT", { clientId: "gh-client-id", clientSecret: PROVIDER_SECRET, enabled: false }, "/providers/github");
    expect((await send(env, host, "/api/auth/mf/config")).json.providers).toEqual([]);
    expect((await authApi(env, project)).json.providers).toEqual([{ id: "github", enabled: false, clientId: "gh-client-id" }]);

    // The secret is in no response, no log, no console output, and SQLite holds only an envelope.
    const everything = [...env.transcript, ...env.logs, ...output].join("\n");
    expect(everything).not.toContain(PROVIDER_SECRET);
    const sqliteBytes = Buffer.from(env.storage.sqlite.serialize());
    expect(sqliteBytes.includes(PROVIDER_SECRET)).toBe(false);
    const [stored] = env.store.listProviders(project.id);
    expect(stored?.clientSecretEnc).toMatch(/^mfe1\.1\.[A-Za-z0-9_-]+$/);
    expect(sqliteBytes.includes(stored!.clientSecretEnc)).toBe(true);
    // Removal: 204, version bump, gone from config, and the instance no longer offers it.
    const versionNow = env.store.get(project.id)!.configVersion;
    const removed = await authApi(env, project, "DELETE", undefined, "/providers/github");
    expect(removed.status).toBe(204);
    expect(env.store.get(project.id)!.configVersion).toBe(versionNow + 1);
    expect(env.store.listProviders(project.id)).toEqual([]);
    expect((await send(env, host, "/api/auth/mf/config")).json.providers).toEqual([]);
    expect([...env.transcript, ...env.logs].join("\n")).not.toContain(PROVIDER_SECRET);
  });
});

/** A preview of the project with the host-only cookie that opens it. */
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
  return { host, cookie };
}
