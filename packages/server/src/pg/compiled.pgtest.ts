/**
 * A1: the server entry compiled with `bun build --compile` runs Better Auth and `pg` (no optional
 * import breaks the compile, no `NODE_ENV` assumption is needed) and serves one real sign-up
 * against the disposable PostgreSQL. Run with `bun run test:pg`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { AuthProvisioner, createAuthCrypto, deriveProjectNames, quoteIdentifier } from "@manyforge/auth-service";
import { projectSiteLabel } from "@manyforge/gateway";
import { DeploymentStore, ProjectAuthStore, openStorage } from "@manyforge/storage";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

const SITE_BASE = "forge-sites.example";
const REPO_ROOT = join(import.meta.dir, "../../../..");
let workDir: string;
let child: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-compiled-")));
  await chmod(workDir, 0o700);
});
afterAll(async () => {
  if (child !== undefined && child.exitCode === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await rm(workDir, { recursive: true, force: true });
});

test("the compiled server entry serves a real sign-up against PostgreSQL", async () => {
  // 1. Compile the production entry point.
  const binary = join(workDir, "manyforge");
  const build = Bun.spawn(// --external playwright-core: the BoxLite SDK (bundled for artifact-hosting mode) has an optional import of it (docs/runtime-interface.md)
    ["bun", "build", "--compile", "--external", "playwright-core", "packages/server/src/main.ts", "--outfile", binary], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [buildOut, buildErr, buildCode] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ]);
  if (buildCode !== 0) throw new Error(`bun build --compile failed:\n${buildOut}\n${buildErr}`);

  // 2. A data root with a provisioned project, prepared by the same code the server uses.
  const dataRoot = join(workDir, "data");
  await mkdir(dataRoot, { mode: 0o700 });
  await chmod(dataRoot, 0o700);
  const key = randomBytes(32);
  const storage = openStorage(join(dataRoot, "manyforge.db"));
  const store = new ProjectAuthStore(storage.db);
  const provisioner = new AuthProvisioner({
    config: { databaseUrl: ADMIN_URL as string },
    store,
    crypto: createAuthCrypto({ masterKey: key }),
  });
  const projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  const provisioned = await provisioner.ensureProvisioned(projectId);
  // Values that must never appear on the binary's stderr.
  const secrets = [
    provisioner.getProjectSecret(projectId) as string,
    new URL(provisioner.getRuntimeConnectionString(projectId) as string).password,
    key.toString("hex"),
    "correct horse battery",
  ];
  await provisioner.close();
  storage.close();
  expect(provisioned.ok).toBe(true);

  // 3. Start the binary with an explicit, minimal environment.
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  await probe.stop(true);
  child = Bun.spawn([binary], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      MANYFORGE_MODE: "static-artifact-only",
      MANYFORGE_DATA_ROOT: dataRoot,
      MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
      MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
      MANYFORGE_SITE_BASE_DOMAIN: SITE_BASE,
      MANYFORGE_PREVIEW_SECRET: randomBytes(32).toString("hex"),
      MANYFORGE_LISTEN_ADDRESS: "127.0.0.1",
      MANYFORGE_LISTEN_PORT: String(port),
      MANYFORGE_AUTH_DATABASE_URL: ADMIN_URL as string,
      MANYFORGE_AUTH_KEY: key.toString("hex"),
    },
  });
  const stderr = new Response(child.stderr as ReadableStream).text();

  const host = `${projectSiteLabel(projectId)}.${SITE_BASE}`;
  let listening = false;
  for (let i = 0; i < 100 && !listening; i++) {
    try {
      const probeResponse = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: "unknown.example" } });
      listening = probeResponse.status === 404;
    } catch {
      await Bun.sleep(100);
    }
  }
  if (!listening) {
    child.kill("SIGKILL");
    throw new Error(`compiled server did not start:\n${await stderr}`);
  }

  // 4. One sign-up through the real socket; the session cookie and the user row prove it ran.
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { host, "content-type": "application/json", origin: `https://${host}` },
    body: JSON.stringify({ email: "compiled@example.com", password: "correct horse battery", name: "Compiled" }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie().some((c) => c.startsWith("__Host-mf_auth.session_token="))).toBe(true);
  expect(((await response.json()) as { user: { email: string } }).user.email).toBe("compiled@example.com");

  const url = new URL(SUPERUSER_URL as string);
  url.pathname = `/${deriveProjectNames(projectId).database}`;
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  try {
    const { rows } = await db.query<{ email: string }>('SELECT email FROM auth."user"');
    expect(rows.map((r) => r.email)).toEqual(["compiled@example.com"]);
  } finally {
    await db.end();
  }

  // 5. Error paths: an API error of each kind, then a PostgreSQL permission error (a 500).
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { host, "content-type": "application/json", origin: `https://${host}`, ...headers },
      body: JSON.stringify(body),
    });
  const credentials = { email: "compiled@example.com", password: "correct horse battery" };
  expect((await post("/api/auth/sign-in/email", { ...credentials, password: "wrong password!" })).status).toBe(401);
  expect((await post("/api/auth/sign-up/email", { ...credentials, name: "X" }, { origin: "https://evil.example" })).status).toBe(403);
  expect((await post("/api/auth/sign-up/email", { email: "s@example.com", password: "x", name: "S" })).status).toBe(400);
  expect((await fetch(`http://127.0.0.1:${port}/api/auth/error?error=ACCESS_DENIED`, { headers: { host }, redirect: "manual" })).status).toBe(302);

  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  const runtimeRole = quoteIdentifier(deriveProjectNames(projectId).runtimeRole);
  try {
    await admin.query(`REVOKE SELECT ON auth."user" FROM ${runtimeRole}`);
    const failed = await post("/api/auth/sign-in/email", credentials);
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe("");
  } finally {
    await admin.query(`GRANT SELECT ON auth."user" TO ${runtimeRole}`);
    await admin.end();
  }
  expect((await post("/api/auth/sign-in/email", credentials)).status).toBe(200);

  // 6. It also shuts down cleanly on SIGTERM, and its stderr carries only ManyForge's own lines.
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  const log = await stderr;
  for (const secret of secrets) expect(log).not.toContain(secret);
  expect(log).not.toContain("postgres://");
  const lines = log.split("\n").filter((line) => line.trim() !== "");
  expect(lines.filter((line) => !line.startsWith("manyforge"))).toEqual([]); // nothing from Better Auth or Bun
  expect(lines.some((line) => /^manyforge-auth: auth handler failed \(\w+ 42501\)$/.test(line))).toBe(true);
}, 120_000);
