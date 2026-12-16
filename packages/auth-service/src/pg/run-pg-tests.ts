/**
 * `bun run test:pg`: starts a disposable PostgreSQL 17 container (pinned by digest), creates the
 * non-superuser admin role ManyForge needs, runs the `*.pgtest.ts` files against it, and always
 * removes the container (also on failure, SIGINT and SIGTERM).
 *
 * `bun run test:pg:socket` (the `--socket` flag): the same, against the REAL platform image. It builds `deploy/postgres`, initializes a
 * disposable named data volume with the image's one-shot `mf-volume-init` (exactly as compose's `postgres-volume-init` does, including
 * `initdb`), starts the server the way the compose file does (uid 999, read-only root, no capabilities, the image's own entrypoint,
 * init SQL and configuration), reaches it as `mf_admin` over a unix socket on a bind-mounted directory
 * (`postgres://mf_admin:...@%2F<dir>/postgres`), and runs the auth-service and app-database suites. Only two things differ from
 * production, both in pg_hba.conf (see `socket-hba.ts`): tenant roles are admitted from the docker network the tests connect from
 * instead of the gate, and a test superuser plus the throwaway admin roles of the provisioner tests are allowed in. The suite
 * therefore proves the code against the same server, locale, grants and `pg_hba` rules that run in production, over the same kind of
 * connection ManyForge uses there.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { TEST_SUPERUSER, overlayHba } from "./socket-hba";

/**
 * The approved official `postgres` images, pinned by digest, by major version. ManyForge supports
 * PostgreSQL 16 (the minimum) and 17; `MANYFORGE_TEST_PG_MAJOR=16|17` selects one, 17 by default. The
 * server's real version is checked after it starts, so a wrong digest cannot pass as the other major.
 * (The `17` digest is also the base of `deploy/postgres`; a unit test keeps the two equal.)
 */
const IMAGES: Readonly<Record<string, string>> = {
  "17": "postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9",
  "16": "postgres@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a",
};
const ARGS = process.argv.slice(2);
const SOCKET_MODE = ARGS.includes("--socket");
const MAJOR = SOCKET_MODE ? "17" : (process.env.MANYFORGE_TEST_PG_MAJOR ?? "17");
const IMAGE = IMAGES[MAJOR];
if (IMAGE === undefined) {
  console.error(`MANYFORGE_TEST_PG_MAJOR must be one of ${Object.keys(IMAGES).join(", ")}`);
  process.exit(2);
}
const REPO_ROOT = join(import.meta.dir, "../../../..");
/**
 * Every `*.pgtest.ts` in the `pg/` directories of auth-service, app-database, data-service, server and
 * auth-client (they are not matched by `bun test`'s default discovery). Socket mode runs the auth suite and the app-database suite only.
 */
const TEST_DIRECTORIES = SOCKET_MODE
  ? [import.meta.dir, join(import.meta.dir, "../../../app-database/src/pg")]
  : [
      import.meta.dir,
      join(import.meta.dir, "../../../app-database/src/pg"),
      join(import.meta.dir, "../../../data-service/src/pg"),
      join(import.meta.dir, "../../../server/src/pg"),
      join(import.meta.dir, "../../../auth-client/src/pg"),
    ];
/** Optional path substrings (`bun run test:pg data-service`) to run a subset; no arguments runs every file. */
const FILTERS = ARGS.filter((arg) => !arg.startsWith("--"));
const TEST_FILES = TEST_DIRECTORIES.filter((directory) => existsSync(directory)).flatMap((cwd) =>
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
const initContainer = `${container}-init`;
const builtImage = `mf-postgres-test:${randomBytes(6).toString("hex")}`;
let volume: string | undefined;
let socketDirectory: string | undefined;
let hbaDirectory: string | undefined;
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
    // The one-shot initializer runs with --rm, but an interrupted run can leave it behind while it holds the volume.
    await docker(["rm", "-f", initContainer]);
    if (volume !== undefined) {
      const removed = await docker(["volume", "rm", "-f", volume]);
      if (removed.code === 0) console.error(`removed volume ${volume}`);
      else if (!/no such volume/i.test(removed.err)) console.error(`WARNING: could not remove volume ${volume}: ${removed.err}`);
    }
    if (SOCKET_MODE) {
      await docker(["rmi", "-f", builtImage]);
      for (const directory of [socketDirectory, hbaDirectory]) if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    }
  })();
  return cleaning;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });
}

async function waitForContainerHealthy(since: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  // Subscribe before inspecting: Docker does not replay a health event that was published before the subscription, so
  // the inspect covers the past and the stream covers the future. No polling and no fixed delay.
  const events = Bun.spawn([
    "docker", "events", "--since", since, "--filter", `container=${container}`,
    "--filter", "event=health_status", "--format", "{{.Action}}",
  ], { stdout: "pipe", stderr: "ignore" });
  const reader = events.stdout.getReader();
  const decoder = new TextDecoder();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timeoutHandle = setTimeout(() => resolve(null), 120_000);
  });
  try {
    const current = await docker(["inspect", "-f", "{{.State.Health.Status}}", container]);
    if (current.code !== 0) throw new Error(`could not inspect PostgreSQL health: ${current.err}`);
    if (current.out === "healthy") return;

    let buffered = "";
    while (Date.now() < deadline) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result === null) throw new Error("PostgreSQL did not become healthy before the readiness deadline");
      if (result.done) break;
      buffered += decoder.decode(result.value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      if (lines.some((line) => line.trim() === "health_status: healthy")) return;
      if (lines.some((line) => line.trim() === "health_status: unhealthy")) {
        throw new Error("PostgreSQL healthcheck reported unhealthy");
      }
    }
    throw new Error("Docker health event stream ended before PostgreSQL became healthy");
  } finally {
    // A losing race leaves a pending read; cancel it (rather than releaseLock) so it cannot reject after return.
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    events.kill();
    void reader.cancel().catch(() => {});
  }
}

async function verifyServer(url: string): Promise<void> {
  // The container health event is readiness; this is a single authentication/query assertion, not a retry loop.
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end().catch(() => {});
  }
}

type Server = {
  readonly adminUrl: string;
  readonly superUrl: string;
  readonly describe: string;
  /** `host:port` a tenant connects to over TCP (the stand-in for the database gate's address). */
  readonly tenantAddress: string;
};

/** The stock official image with a superuser password, as before. */
async function startStock(): Promise<Server> {
  // The password travels in the environment of the docker CLI process, never on its command line.
  const startedAt = new Date().toISOString();
  starting = docker(
    [
      "run", "--rm", "-d", "--name", container, "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD",
      // Probe TCP, not the unix socket: the stock entrypoint's temporary init server listens on a socket only, so a
      // socket probe would report healthy before the final TCP server exists.
      "--health-cmd", "/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin pg_isready -q -h 127.0.0.1 -p 5432 -U postgres -d postgres",
      "--health-interval", "1s", "--health-timeout", "2s", "--health-retries", "120",
      "--label", "manyforge-test=auth-pg", IMAGE as string,
    ],
    { POSTGRES_PASSWORD: superPassword },
  );
  const started = (await starting) as Awaited<ReturnType<typeof docker>>;
  if (started.code !== 0) throw new Error(`docker run failed: ${started.err}`);

  const portLine = await docker(["port", container, "5432/tcp"]);
  const port = /:(\d+)$/m.exec(portLine.out)?.[1];
  if (portLine.code !== 0 || port === undefined) throw new Error(`could not resolve the mapped port: ${portLine.err}`);

  const superUrl = `postgres://postgres:${superPassword}@127.0.0.1:${port}/postgres`;
  await waitForContainerHealthy(startedAt);
  await verifyServer(superUrl);
  const setup = new Client({ connectionString: superUrl });
  await setup.connect();
  try {
    await setup.query(`CREATE ROLE mf_admin LOGIN NOSUPERUSER CREATEDB CREATEROLE NOBYPASSRLS PASSWORD '${adminPassword}'`);
    // The maintenance database for the admin role; only its own connections matter here.
    await setup.query("GRANT CONNECT ON DATABASE postgres TO mf_admin");
    // What deploy/postgres/init.sql grants the platform admin beyond that: per-database settings of superuser-only parameters, and signalling the
    // backends of the roles it created (PostgreSQL 15 and 16+; the app-database provisioner and quota watcher need both).
    await setup.query("GRANT SET ON PARAMETER temp_file_limit TO mf_admin");
    await setup.query("GRANT pg_signal_backend TO mf_admin");
  } finally {
    await setup.end();
  }
  return {
    adminUrl: `postgres://mf_admin:${adminPassword}@127.0.0.1:${port}/postgres`,
    superUrl,
    describe: `the stock postgres image ${IMAGE}`,
    tenantAddress: `127.0.0.1:${port}`,
  };
}

/** The platform image built from `deploy/postgres`, run like compose runs it, reached over a unix socket. */
async function startPlatformImage(): Promise<Server> {
  const build = await docker(["build", "-q", "-t", builtImage, join(REPO_ROOT, "deploy/postgres")]);
  if (build.code !== 0) throw new Error(`docker build deploy/postgres failed: ${build.err}`);

  const network = await docker(["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Subnet}}"]);
  const subnet = network.out;
  if (network.code !== 0 || !/^[0-9.]+\/[0-9]+$/.test(subnet)) throw new Error(`could not read the docker bridge subnet: ${network.err}`);

  socketDirectory = mkdtempSync(join(tmpdir(), "mf-pg-socket-"));
  chmodSync(socketDirectory, 0o777); // the image's user (uid 999) creates the socket in it
  hbaDirectory = mkdtempSync(join(tmpdir(), "mf-pg-hba-"));
  const hbaFile = join(hbaDirectory, "pg_hba.conf");
  writeFileSync(hbaFile, overlayHba(readFileSync(join(REPO_ROOT, "deploy/postgres/pg_hba.conf"), "utf8"), { clientSubnet: subnet }));
  chmodSync(hbaDirectory, 0o755);
  chmodSync(hbaFile, 0o644);

  // The image no longer initializes its own cluster: do what compose's postgres-volume-init does, on a disposable
  // named volume, and never leave it behind. initdb runs with the same hardening and, like the server, without any
  // password in its environment or command line.
  volume = `mf-auth-pg-vol-${randomBytes(6).toString("hex")}`;
  const volumeCreated = await docker(["volume", "create", volume]);
  if (volumeCreated.code !== 0) throw new Error(`could not create the disposable data volume: ${volumeCreated.err}`);
  starting = docker([
    "run", "--rm", "--name", initContainer,
    "--user", "999:999", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1m",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "-e", "MF_PG_INITIALIZE=1",
    "-v", `${volume}:/var/lib/postgresql/data`,
    "--entrypoint", "/bin/sh",
    builtImage, "/usr/local/bin/mf-volume-init",
  ]);
  const initialized = (await starting) as Awaited<ReturnType<typeof docker>>;
  if (initialized.code !== 0) throw new Error(`mf-volume-init failed: ${initialized.err || initialized.out}`);

  const startedAt = new Date().toISOString();
  starting = docker(
    [
      "run", "-d", "--name", container, "-p", "127.0.0.1::5432",
      "--user", "999:999", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--memory", "512m",
      "--health-cmd", "/usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin pg_isready -q -h /run/manyforge-pg -U postgres -d postgres",
      "--health-interval", "1s", "--health-timeout", "2s", "--health-retries", "120",
      "-e", "MF_PG_ADMIN_PASSWORD",
      "-v", `${volume}:/var/lib/postgresql/data`,
      "-v", `${socketDirectory}:/run/manyforge-pg`,
      "-v", `${hbaFile}:/etc/mf-postgres/pg_hba.conf:ro`,
      "--label", "manyforge-test=auth-pg-socket",
      builtImage,
      // The image listens on its compose network address; the test client comes through the published port.
      "-c", "listen_addresses=*",
    ],
    { MF_PG_ADMIN_PASSWORD: adminPassword },
  );
  const started = (await starting) as Awaited<ReturnType<typeof docker>>;
  if (started.code !== 0) throw new Error(`docker run failed: ${started.err}`);

  const adminUrl = `postgres://mf_admin:${adminPassword}@${encodeURIComponent(socketDirectory)}/postgres`;
  await waitForContainerHealthy(startedAt);
  await verifyServer(adminUrl);

  // The harness's own superuser, created through the image's local peer line (the only way in as `postgres`), to plant hostile state.
  const superSql = `CREATE ROLE ${TEST_SUPERUSER} LOGIN SUPERUSER PASSWORD '${superPassword}'`;
  const created = await docker(["exec", "-u", "999", container, "psql", "-X", "-q", "-h", "/run/manyforge-pg", "-U", "postgres", "-d", "postgres", "-c", superSql]);
  if (created.code !== 0) throw new Error(`could not create the test superuser: ${created.err}`);
  const portLine = await docker(["port", container, "5432/tcp"]);
  const port = /:(\d+)$/m.exec(portLine.out)?.[1];
  if (portLine.code !== 0 || port === undefined) throw new Error(`could not resolve the mapped port: ${portLine.err}`);
  return {
    adminUrl,
    superUrl: `postgres://${TEST_SUPERUSER}:${superPassword}@127.0.0.1:${port}/postgres`,
    describe: `deploy/postgres (built from ${IMAGE}), mf_admin over the unix socket ${socketDirectory}`,
    tenantAddress: `127.0.0.1:${port}`,
  };
}

let exitCode = 1;
try {
  if (TEST_FILES.length === 0) throw new Error("no *.pgtest.ts files found");
  const server = SOCKET_MODE ? await startPlatformImage() : await startStock();
  const setup = new Client({ connectionString: server.superUrl });
  await setup.connect();
  try {
    const { rows } = await setup.query<{ version_num: number; version: string }>(
      "SELECT current_setting('server_version_num')::int AS version_num, current_setting('server_version') AS version",
    );
    const actual = Math.floor((rows[0]?.version_num ?? 0) / 10000);
    if (String(actual) !== MAJOR) throw new Error(`image for PostgreSQL ${MAJOR} runs server ${rows[0]?.version ?? "unknown"}`);
    console.error(`test:pg server: PostgreSQL ${rows[0]?.version} (major ${MAJOR}); ${server.describe}`);
  } finally {
    await setup.end();
  }

  const proc = Bun.spawn(["bun", "test", "--timeout", "30000", ...TEST_FILES], {
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      MANYFORGE_TEST_PG_ADMIN_URL: server.adminUrl,
      MANYFORGE_TEST_PG_SUPERUSER_URL: server.superUrl,
      MANYFORGE_TEST_PG_TENANT_ADDRESS: server.tenantAddress,
      MANYFORGE_TEST_PG_TARGET: SOCKET_MODE ? "platform-image-socket" : "stock",
    },
  });
  exitCode = await proc.exited;
} catch (error) {
  console.error(`test:pg failed before the tests could run: ${(error as Error).message}`);
} finally {
  await cleanup();
}
process.exit(exitCode);
