/**
 * `bun run test:s3`: starts a disposable SeaweedFS S3 server (pinned by digest) with random credentials,
 * runs the `*.s3test.ts` files against it and always removes the container (also on failure, SIGINT and
 * SIGTERM). Opt-in, like `test:pg`: it needs Docker and is not part of `bun run test`.
 *
 * MinIO's community images are no longer published, so SeaweedFS (a mature S3 gateway) stands in for
 * "a real S3-compatible server" here. Cloudflare R2 itself is not exercised by this test.
 *
 * The tests receive the endpoint and credentials through MANYFORGE_TEST_S3_* environment variables.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** chrislusf/seaweedfs 4.57 (linux/amd64), pinned by digest. Bump deliberately and re-run. */
const IMAGE = "chrislusf/seaweedfs@sha256:ac75168c58bd25cb9a01ae7e41647373c53a20894ed5696f3aa2d17f12a29e6f";
const BUCKET = "manyforge-test";
const root = join(import.meta.dir, "..");
const TEST_FILES = [...new Bun.Glob("packages/*/src/s3/*.s3test.ts").scanSync({ cwd: root })].sort();
const FILTERS = process.argv.slice(2);
const files = TEST_FILES.filter((file) => FILTERS.length === 0 || FILTERS.some((filter) => file.includes(filter)));

async function docker(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

const accessKeyId = `AKIA${randomBytes(8).toString("hex").toUpperCase()}`;
const secretAccessKey = randomBytes(24).toString("base64url");
// A random name chosen before anything starts, so cleanup works even if interrupted before `docker run` reports.
const container = `mf-s3-${randomBytes(6).toString("hex")}`;
let scratch: string | undefined;
let starting: Promise<unknown> | undefined;
let cleaning: Promise<void> | undefined;

function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    await starting?.catch(() => {});
    const result = await docker(["rm", "-f", "-v", container]);
    if (result.code === 0) console.error(`removed container ${container}`);
    else if (!/no such container/i.test(result.err)) console.error(`WARNING: could not remove container ${container}: ${result.err}`);
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  })();
  return cleaning;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => void cleanup().finally(() => process.exit(130)));
}

async function waitForServer(endpoint: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      // Any HTTP answer (an unsigned request is a 403) means the S3 gateway is up.
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      return;
    } catch (error) {
      last = (error as Error).message;
      await Bun.sleep(300);
    }
  }
  throw new Error(`SeaweedFS did not become ready: ${last}`);
}

let exitCode = 1;
try {
  if (files.length === 0) throw new Error("no *.s3test.ts files found");
  scratch = await mkdtemp(join(tmpdir(), "mf-s3-"));
  await chmod(scratch, 0o700);
  const config = join(scratch, "s3.json");
  await writeFile(
    config,
    JSON.stringify({ identities: [{ name: "manyforge-test", credentials: [{ accessKey: accessKeyId, secretKey: secretAccessKey }], actions: ["Admin", "Read", "Write", "List", "Tagging"] }] }),
    { mode: 0o644 },
  );
  starting = docker([
    "run", "--rm", "-d", "--name", container, "-p", "127.0.0.1::8333",
    "--label", "manyforge-test=s3",
    "-v", `${config}:/etc/s3.json:ro`,
    IMAGE, "server", "-s3", "-s3.config=/etc/s3.json", "-dir=/data",
  ]);
  const started = (await starting) as Awaited<ReturnType<typeof docker>>;
  if (started.code !== 0) throw new Error(`docker run failed: ${started.err}`);
  const portLine = await docker(["port", container, "8333/tcp"]);
  const port = /:(\d+)$/m.exec(portLine.out)?.[1];
  if (portLine.code !== 0 || port === undefined) throw new Error(`could not resolve the mapped port: ${portLine.err}`);
  const endpoint = `http://127.0.0.1:${port}`;
  await waitForServer(endpoint);
  console.error(`SeaweedFS ready on ${endpoint} (container ${container}); running ${files.length} file(s)`);

  // `./` makes bun treat the arguments as paths (it does not discover `.s3test.ts` by name).
  const proc = Bun.spawn(["bun", "test", "--timeout", "60000", ...files.map((file) => `./${file}`)], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      MANYFORGE_TEST_S3_ENDPOINT: endpoint,
      MANYFORGE_TEST_S3_BUCKET: BUCKET,
      MANYFORGE_TEST_S3_ACCESS_KEY_ID: accessKeyId,
      MANYFORGE_TEST_S3_SECRET_ACCESS_KEY: secretAccessKey,
    },
  });
  exitCode = await proc.exited;
} catch (error) {
  console.error((error as Error).message);
} finally {
  await cleanup();
}
process.exit(exitCode);
