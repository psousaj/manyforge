/**
 * Starts what the dashboard needs to be driven faithfully, once per `playwright test` run:
 *
 *  1. a REAL ManyForge server from source (`bun packages/server/src/main.ts`): static-artifact-only mode, a temporary 0700 data root,
 *     the operator password hash `hash-password` produced, the management host `manage.forge.example`, serving the dashboard build
 *     (`packages/dashboard/dist`, which the `e2e` script builds first). Nothing about the server is relaxed for the test.
 *  2. a TLS front for it, because the dashboard cookie is `__Host-` + `Secure` and the same-origin proof needs `Origin:
 *     https://manage.forge.example` exactly (default port 443). The browser is launched with `--host-resolver-rules` that map
 *     `manage.forge.example:443` to this front, so it really browses `https://manage.forge.example/dashboard/`; the front presents a
 *     throwaway self-signed certificate (the context sets `ignoreHTTPSErrors`) and relays bytes to the server with the Host header intact.
 *
 * The teardown stops both and removes the temporary directory. Nothing here polls or sleeps: readiness is the server's own
 * "listening" line.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createTlsServer, type Server as TlsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const MANAGEMENT_HOST = "manage.forge.example";
export const OPERATOR_PASSWORD = "correct horse battery staple";
export const DEFAULT_PROXY_PORT = 18443;

const repoRoot = resolve(import.meta.dirname, "../../..");

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

/** Resolves on the server's own "listening" line; rejects with what it printed if it exits first. */
export function started(child: ChildProcess): Promise<void> {
  return new Promise((done, fail) => {
    let output = "";
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (/listening on /.test(output)) done();
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code, signal) => fail(new Error(`the ManyForge server exited before it listened (code ${code}, signal ${signal}):\n${output}`)));
  });
}

export function exited(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    child.once("exit", () => done());
  });
}

function listen(server: TlsServer, port: number): Promise<void> {
  return new Promise((done, fail) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      fail(error.code === "EADDRINUSE" ? new Error(`port ${port} is in use; set E2E_PROXY_PORT to a free one`) : error),
    );
    server.listen(port, "127.0.0.1", () => done());
  });
}

/**
 * The TLS front for a server on `serverPort`: a throwaway self-signed certificate for the management host (written to `work`), every
 * request relayed with its headers intact. Resolves with the function that closes it.
 */
export async function startTlsFront({ work, serverPort, proxyPort }: { work: string; serverPort: number; proxyPort: number }): Promise<() => Promise<void>> {
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-keyout", join(work, "key.pem"), "-out", join(work, "cert.pem"), "-subj", `/CN=${MANAGEMENT_HOST}`, "-addext", `subjectAltName=DNS:${MANAGEMENT_HOST}`,
    ],
    { stdio: "ignore" },
  );

  const front = createTlsServer({ key: readFileSync(join(work, "key.pem")), cert: readFileSync(join(work, "cert.pem")) }, (incoming, outgoing) => {
    const upstream = httpRequest(
      { host: "127.0.0.1", port: serverPort, method: incoming.method, path: incoming.url, headers: incoming.headers },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
  await listen(front, proxyPort);
  return async () => {
    front.closeAllConnections();
    await new Promise<void>((done) => front.close(() => done()));
  };
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const bun = process.env.BUN ?? "bun";
  const proxyPort = Number(process.env.E2E_PROXY_PORT ?? DEFAULT_PROXY_PORT);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "manyforge-e2e-")));
  const dataRoot = join(work, "data");
  mkdirSync(dataRoot, { mode: 0o700 });

  // The operator hash comes from the real `hash-password` entry point (one line on stdin, the argon2id string on stdout).
  const hashed = spawnSync(bun, [join(repoRoot, "packages/server/src/hash-password-main.ts")], { input: `${OPERATOR_PASSWORD}\n`, encoding: "utf8" });
  if (hashed.status !== 0) throw new Error(`hash-password failed: ${hashed.stderr}`);
  const operatorHash = hashed.stdout.trim();

  const serverPort = await freePort();
  const server = spawn(bun, [join(repoRoot, "packages/server/src/main.ts")], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? work,
      MANYFORGE_MODE: "static-artifact-only",
      MANYFORGE_DATA_ROOT: dataRoot,
      MANYFORGE_LISTEN_ADDRESS: "127.0.0.1",
      MANYFORGE_LISTEN_PORT: String(serverPort),
      MANYFORGE_MANAGEMENT_HOST: MANAGEMENT_HOST,
      MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
      MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
      MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
      MANYFORGE_OPERATOR_PASSWORD_HASH: operatorHash,
    },
  });
  await started(server);

  const closeFront = await startTlsFront({ work, serverPort, proxyPort });

  // Workers inherit this: the browser maps the management host (default port) to the TLS front.
  process.env.E2E_PROXY_PORT = String(proxyPort);

  return async () => {
    await closeFront();
    server.kill("SIGTERM");
    await exited(server);
    rmSync(work, { recursive: true, force: true });
  };
}
