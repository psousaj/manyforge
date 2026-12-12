/**
 * `bun run test:pg`: starts a disposable PostgreSQL 17 container (pinned by digest), creates the
 * non-superuser admin role ManyForge needs, runs the `*.pgtest.ts` files against it, and always
 * removes the container (also on failure, SIGINT and SIGTERM).
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Client } from "pg";

/**
 * The approved official `postgres` images, pinned by digest, by major version. ManyForge supports
 * PostgreSQL 16 (the minimum) and 17; `MANYFORGE_TEST_PG_MAJOR=16|17` selects one, 17 by default. The
 * server's real version is checked after it starts, so a wrong digest cannot pass as the other major.
 */
const IMAGES: Readonly<Record<string, string>> = {
  "17": "postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9",
  "16": "postgres@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a",
};
const MAJOR = process.env.MANYFORGE_TEST_PG_MAJOR ?? "17";
const IMAGE = IMAGES[MAJOR];
if (IMAGE === undefined) {
  console.error(`MANYFORGE_TEST_PG_MAJOR must be one of ${Object.keys(IMAGES).join(", ")}`);
  process.exit(2);
}
/**
 * Every `*.pgtest.ts` in the `pg/` directories of auth-service, data-service, server and
 * auth-client (they are not matched by `bun test`'s default discovery).
 */
const TEST_DIRECTORIES = [
  import.meta.dir,
  join(import.meta.dir, "../../../data-service/src/pg"),
  join(import.meta.dir, "../../../server/src/pg"),
  join(import.meta.dir, "../../../auth-client/src/pg"),
];
/** Optional path substrings (`bun run test:pg data-service`) to run a subset; no arguments runs every file. */
const FILTERS = process.argv.slice(2);
const TEST_FILES = TEST_DIRECTORIES.flatMap((cwd) =>
  [...new Bun.Glob("*.pgtest.ts").scanSync({ cwd })].sort().map((file) => join(cwd, file)),
).filter((file) => FILTERS.length === 0 || FILTERS.some((filter) => file.includes(filter)));

async function docker(
  args: string[],
  env?: Record<string, string>,
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    ...(env !== undefined ? { env: { ...process.env, ...env } } : {}),
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

const superPassword = randomBytes(24).toString("hex");
const adminPassword = randomBytes(24).toString("hex");
// A random name, chosen before anything starts, so cleanup works even if we are interrupted before
// `docker run` has reported a container id.
const container = `mf-auth-pg-${randomBytes(6).toString("hex")}`;
let starting: Promise<unknown> | undefined;
let cleaning: Promise<void> | undefined;

function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    // Let an in-flight `docker run` finish first, otherwise the container could appear after we removed nothing.
    await starting?.catch(() => {});
    const result = await docker(["rm", "-f", "-v", container]);
    if (result.code === 0) console.error(`removed container ${container}`);
    else if (!/no such container/i.test(result.err)) {
      console.error(`WARNING: could not remove container ${container}: ${result.err}`);
    }
  })();
  return cleaning;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });
}

async function waitForServer(url: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = "";
  while (Date.now() < deadline) {
    // The image's init phase listens on a unix socket only, so a TCP success means the final server.
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("SELECT 1");
      await client.end();
      return;
    } catch (error) {
      last = (error as Error).message;
      await client.end().catch(() => {});
      await Bun.sleep(300);
    }
  }
  throw new Error(`PostgreSQL did not become ready: ${last}`);
}

let exitCode = 1;
try {
  if (TEST_FILES.length === 0) throw new Error("no *.pgtest.ts files found");
  // The password travels in the environment of the docker CLI process, never on its command line.
  starting = docker(
    [
      "run", "--rm", "-d", "--name", container, "-p", "127.0.0.1::5432",
      "-e", "POSTGRES_PASSWORD",
      "--label", "manyforge-test=auth-pg",
      IMAGE,
    ],
    { POSTGRES_PASSWORD: superPassword },
  );
  const started = (await starting) as Awaited<ReturnType<typeof docker>>;
  if (started.code !== 0) throw new Error(`docker run failed: ${started.err}`);

  const portLine = await docker(["port", container, "5432/tcp"]);
  const port = /:(\d+)$/m.exec(portLine.out)?.[1];
  if (portLine.code !== 0 || port === undefined) throw new Error(`could not resolve the mapped port: ${portLine.err}`);

  const superUrl = `postgres://postgres:${superPassword}@127.0.0.1:${port}/postgres`;
  await waitForServer(superUrl);

  const setup = new Client({ connectionString: superUrl });
  await setup.connect();
  try {
    const { rows } = await setup.query<{ version_num: number; version: string }>(
      "SELECT current_setting('server_version_num')::int AS version_num, current_setting('server_version') AS version",
    );
    const actual = Math.floor((rows[0]?.version_num ?? 0) / 10000);
    if (String(actual) !== MAJOR) throw new Error(`image for PostgreSQL ${MAJOR} runs server ${rows[0]?.version ?? "unknown"}`);
    console.error(`test:pg server: PostgreSQL ${rows[0]?.version} (major ${MAJOR}, ${IMAGE})`);
    await setup.query(`CREATE ROLE mf_admin LOGIN NOSUPERUSER CREATEDB CREATEROLE NOBYPASSRLS PASSWORD '${adminPassword}'`);
    // The maintenance database for the admin role; only its own connections matter here.
    await setup.query("GRANT CONNECT ON DATABASE postgres TO mf_admin");
  } finally {
    await setup.end();
  }

  const proc = Bun.spawn(["bun", "test", ...TEST_FILES], {
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      MANYFORGE_TEST_PG_ADMIN_URL: `postgres://mf_admin:${adminPassword}@127.0.0.1:${port}/postgres`,
      MANYFORGE_TEST_PG_SUPERUSER_URL: superUrl,
    },
  });
  exitCode = await proc.exited;
} catch (error) {
  console.error(`test:pg failed before the tests could run: ${(error as Error).message}`);
} finally {
  await cleanup();
}
process.exit(exitCode);
