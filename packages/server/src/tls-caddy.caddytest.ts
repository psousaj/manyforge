/**
 * Opt-in integration test: the real Caddy in front of the real ManyForge listener (issue #9,
 * ADR 0004). Run with `bun run test:caddy`, which fetches the pinned, checksum-verified Caddy
 * (`scripts/fetch-caddy.sh`) and points `MANYFORGE_CADDY_BIN` at it. Without that variable every
 * test here is skipped, and the file is not matched by `bun test`'s default discovery.
 *
 * Everything stays on 127.0.0.1: Caddy's internal CA issues the certificates (no ACME, no DNS, no
 * public exposure), the client connects to a loopback port and chooses the name with SNI and `Host`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { Socket } from "node:net";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCaddyfile } from "./caddyfile";
import type { ServerConfig, TlsConfig } from "./config";
import { startServer, type RunningServer } from "./server";
import { FakeTxtVerifier } from "./domains/testing";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, encodeArtifactUpload } from "./upload-format";

const CADDY = process.env.MANYFORGE_CADDY_BIN;
const PINNED_VERSION = "v2.11.9";
const MGMT = "manage.mf.test";
const PREVIEW_BASE = "mf-previews.test";
const SITE_BASE = "mf-sites.test";

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }));
  const ports = servers.map((server) => server.port as number);
  for (const server of servers) await server.stop(true);
  return ports;
}

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string };

/** One request to `127.0.0.1:<port>` presenting `name` as SNI (and, unless overridden, as `Host`). */
function request(
  options: { port: number; name: string; ca?: string; host?: string; path?: string; method?: string; headers?: Record<string, string>; body?: Uint8Array; tls?: boolean; localAddress?: string },
): Promise<Reply> {
  const { port, name, ca, host = name, path = "/", method = "GET", headers = {}, body, tls = true, localAddress } = options;
  return new Promise((resolve, reject) => {
    const base = { host: "127.0.0.1", port, path, method, headers: { host, ...headers }, agent: false as const, ...(localAddress !== undefined ? { localAddress } : {}) };
    const req =
      tls
        ? httpsRequest({ ...base, servername: name, ca: ca as string, rejectUnauthorized: true }, onResponse)
        : httpRequest(base, onResponse);
    function onResponse(res: import("node:http").IncomingMessage) {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode as number, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }),
      );
      res.on("error", reject);
    }
    req.setTimeout(20_000, () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

type CaddyProcess = { readonly root: string; readonly stop: () => Promise<void>; readonly log: () => string };

async function startCaddy(caddyfile: string, dir: string, storage: string, httpsPort: number): Promise<CaddyProcess> {
  const file = join(dir, "Caddyfile");
  await writeFile(file, caddyfile, { mode: 0o600 });
  const proc = Bun.spawn([CADDY as string, "run", "--config", file, "--adapter", "caddyfile"], {
    env: { PATH: process.env.PATH ?? "/usr/bin", HOME: dir, XDG_CONFIG_HOME: join(dir, "xdg-config"), XDG_DATA_HOME: join(dir, "xdg-data") },
    stdout: "ignore",
    stderr: "pipe",
  });
  let log = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) log += decoder.decode(chunk);
  })();
  const rootFile = join(storage, "pki", "authorities", "local", "root.crt");
  const deadline = Date.now() + 20_000;
  let root: string | undefined;
  while (Date.now() < deadline && root === undefined) {
    if (proc.exitCode !== null) throw new Error(`caddy exited early (${proc.exitCode}):\n${log}`);
    try {
      root = await readFile(rootFile, "utf8");
      // The root exists before the listener is up; wait for the HTTPS port to accept connections.
      await new Promise<void>((resolve, reject) => {
        const probe = new Socket();
        probe.once("connect", () => (probe.destroy(), resolve()));
        probe.once("error", reject);
        probe.connect(httpsPort, "127.0.0.1");
      });
    } catch {
      root = undefined;
      await Bun.sleep(100);
    }
  }
  if (root === undefined) {
    proc.kill();
    throw new Error(`caddy did not become ready:\n${log}`);
  }
  return {
    root,
    log: () => log,
    stop: async () => {
      proc.kill("SIGTERM");
      await proc.exited;
    },
  };
}

describe.skipIf(CADDY === undefined)("Caddy in front of ManyForge (real Caddy, internal CA, loopback)", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  async function tempDir(): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "mf-caddy-")));
    await chmod(dir, 0o700);
    dirs.push(dir);
    return dir;
  }
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  test("the Caddy binary is the pinned release", async () => {
    const proc = Bun.spawn([CADDY as string, "version"], { stdout: "pipe" });
    const out = await new Response(proc.stdout).text();
    expect(out.startsWith(`${PINNED_VERSION} `)).toBe(true);
  });

  describe("the full static flow over HTTPS", () => {
    let running: RunningServer;
    let caddy: CaddyProcess;
    let ports: { listen: number; ask: number; http: number; https: number };
    let adminToken: string;
    let tls: TlsConfig;
    let storage: string;

    beforeAll(async () => {
      const [listen, ask, http, https] = (await freePorts(4)) as [number, number, number, number];
      ports = { listen, ask, http, https };
      const dataRoot = await tempDir();
      const caddyDir = await tempDir();
      storage = join(caddyDir, "storage");
      tls = { askPort: ask, ca: "internal", httpPort: http, httpsPort: https, caddyStorage: storage };
      const config: ServerConfig = {
        mode: "static-artifact-only",
        dataRoot,
        hostLayout: "nested",
        managementHost: MGMT,
        previewBaseDomain: PREVIEW_BASE,
        siteBaseDomain: SITE_BASE,
        previewSecret: new Uint8Array(32).fill(5),
        listenAddress: "127.0.0.1",
        listenPort: listen,
        trustedProxies: [],
        tls,
      };
      const printed: string[] = [];
      running = await startServer(config, { print: (text) => printed.push(text) });
      cleanups.push(() => running.stop());
      adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      caddy = await startCaddy(generateCaddyfile({ ...config, tls }), caddyDir, storage, https);
      cleanups.push(() => caddy.stop());
    }, 60_000);

    const https = (name: string, init: Omit<Parameters<typeof request>[0], "port" | "name" | "ca"> & { host?: string } = {}) =>
      request({ port: ports.https, name, ca: caddy.root, ...init });
    const json = (value: unknown, headers: Record<string, string>) => ({
      headers: { ...headers, "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(value)),
    });

    test("preview, publish, update and rollback all work through HTTPS", async () => {
      const created = await https(MGMT, { method: "POST", path: "/v1/projects", headers: { authorization: `Bearer ${adminToken}` } });
      expect(created.status).toBe(201);
      // Caddy's edge adds HSTS (host-only) and strips its own Server header; ManyForge's headers pass through.
      expect(created.headers["strict-transport-security"]).toBe("max-age=31536000");
      expect(created.headers["server"]).toBeUndefined();
      expect(created.headers["cache-control"]).toBe("no-store");
      const project = JSON.parse(created.text) as { id: string; token: string; siteUrl: string };
      const siteHost = new URL(project.siteUrl).host;
      const bearer = { authorization: `Bearer ${project.token}` };

      const upload = (files: Record<string, string>) => {
        const encoded = encodeArtifactUpload(files);
        return https(MGMT, {
          method: "POST",
          path: `/v1/projects/${project.id}/artifacts`,
          headers: { ...bearer, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(encoded.contentLength) },
          body: encoded.body,
        }).then((reply) => ({ reply, digest: encoded.digest }));
      };
      const preview = async (digest: string) => {
        const made = await https(MGMT, { method: "POST", path: `/v1/projects/${project.id}/previews`, ...json({ digest, ttlSeconds: 120 }, bearer) });
        expect(made.status).toBe(201);
        return JSON.parse(made.text) as { accessUrl: string; url: string };
      };
      const publish = (digest: string, expected: string | null) =>
        https(MGMT, { method: "POST", path: `/v1/projects/${project.id}/publish`, ...json({ digest, expectedCurrentDigest: expected }, bearer) });

      const v1 = await upload({ "index.html": "<h1>version one</h1>" });
      expect(v1.reply.status).toBe(201);
      const v2 = await upload({ "index.html": "<h1>version two</h1>" });
      expect(v2.reply.status).toBe(201);

      // HTTPS preview: token exchange (Secure cookie) then the page. First contact issues the certificate.
      const access = new URL((await preview(v1.digest)).accessUrl);
      expect(access.protocol).toBe("https:");
      const exchange = await https(access.host, { path: `${access.pathname}${access.search}` });
      expect(exchange.status).toBe(303);
      const setCookie = (exchange.headers["set-cookie"] as string[])[0] as string;
      expect(setCookie).toContain("__Host-mf_preview=");
      expect(setCookie).toContain("Secure");
      expect(exchange.headers["strict-transport-security"]).toBe("max-age=31536000");
      const cookie = setCookie.split(";")[0] as string;
      const page = await https(access.host, { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(page.text).toBe("<h1>version one</h1>");
      expect(page.headers["x-robots-tag"]).toBe("noindex");
      expect((await https(access.host)).status).toBe(404); // no credential, no preview

      // Publish, update, roll back; the site host is public and always serves the pointer's release.
      expect((await https(siteHost)).status).toBe(404); // nothing published yet
      expect((await publish(v1.digest, null)).status).toBe(200);
      const live1 = await https(siteHost);
      expect(live1.text).toBe("<h1>version one</h1>");
      expect(live1.headers["x-robots-tag"]).toBeUndefined();
      expect(live1.headers["strict-transport-security"]).toBe("max-age=31536000");

      await preview(v2.digest);
      expect((await publish(v2.digest, v1.digest)).status).toBe(200);
      expect((await https(siteHost)).text).toBe("<h1>version two</h1>");

      const back = await https(MGMT, {
        method: "POST",
        path: `/v1/projects/${project.id}/rollback`,
        ...json({ toDigest: v1.digest, expectedCurrentDigest: v2.digest }, bearer),
      });
      expect(back.status).toBe(200);
      expect((await https(siteHost)).text).toBe("<h1>version one</h1>");

      // Port 80 only redirects to HTTPS.
      const plain = await request({ port: ports.http, name: siteHost, tls: false, path: "/a?b=1" });
      expect(plain.status).toBe(308);
      // A non-default HTTPS port is kept in the redirect.
      expect(plain.headers["location"]).toBe(`https://${siteHost}:${ports.https}/a?b=1`);

      // The `ask` allows the live names and refuses an unknown host (deleted and expired previews: unit tests).
      const ask = async (name: string) =>
        (await fetch(`http://127.0.0.1:${ports.ask}/ask?domain=${encodeURIComponent(name)}`)).status;
      expect(await ask(siteHost)).toBe(200);
      expect(await ask(access.host)).toBe(200);
      expect(await ask("unknown.mf.test")).toBe(403);
    }, 60_000);

    test("a name ManyForge does not serve gets no certificate: the TLS handshake fails", async () => {
      const unknownPreview = `${"0".repeat(32)}.preview.${PREVIEW_BASE}`;
      const unknownProject = `prj-00000000-0000-4000-8000-000000000000.${SITE_BASE}`;
      for (const name of ["unknown.mf.test", "evil.example", unknownPreview, unknownProject, `x.${MGMT}`]) {
        await expect(https(name)).rejects.toThrow();
      }
      // No SNI at all (a scanner connecting by IP) is refused too.
      await expect(https("127.0.0.1")).rejects.toThrow();
      // Caddy never even tried to obtain a certificate for a refused name, and its storage holds
      // none: only names that ManyForge approved (earlier tests served the management host, a site
      // and previews) have a certificate directory.
      const refused = ["unknown.mf.test", "evil.example", unknownPreview, unknownProject, `x.${MGMT}`, "127.0.0.1"];
      for (const name of refused) expect(caddy.log()).not.toContain(`"server_name":"${name}"`);
      const issued = await readdir(join(storage, "certificates", "local"));
      expect(issued).toContain(MGMT); // the positive control: this storage layout does list real certificates
      for (const name of refused) expect(issued).not.toContain(name);
      for (const name of issued) {
        expect(name === MGMT || name.endsWith(`.preview.${PREVIEW_BASE}`) || name.endsWith(`.${SITE_BASE}`)).toBe(true);
      }
    }, 60_000);

    test("an expired preview gets no new certificate", async () => {
      const created = await https(MGMT, { method: "POST", path: "/v1/projects", headers: { authorization: `Bearer ${adminToken}` } });
      const project = JSON.parse(created.text) as { id: string; token: string };
      const encoded = encodeArtifactUpload({ "index.html": "x" });
      const bearer = { authorization: `Bearer ${project.token}` };
      await https(MGMT, {
        method: "POST",
        path: `/v1/projects/${project.id}/artifacts`,
        headers: { ...bearer, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(encoded.contentLength) },
        body: encoded.body,
      });
      const made = await https(MGMT, {
        method: "POST",
        path: `/v1/projects/${project.id}/previews`,
        ...json({ digest: encoded.digest, ttlSeconds: 1 }, bearer),
      });
      const host = new URL((JSON.parse(made.text) as { url: string }).url).host;
      await Bun.sleep(1_200);
      await expect(https(host)).rejects.toThrow();
    }, 60_000);

    test("only managed hosts are proxied: a mismatched Host is an empty 404 from Caddy", async () => {
      const reply = await https(MGMT, { host: "other.example" });
      expect(reply.status).toBe(404);
      expect(reply.text).toBe("");
      expect(reply.headers["cache-control"]).toBeUndefined(); // Caddy's answer, not ManyForge's
    });

    test("the ask endpoint is not reachable through Caddy and the listener is loopback", async () => {
      expect((await https(MGMT, { path: `/ask?domain=${MGMT}` })).status).toBe(404);
      expect(running.hostname).toBe("127.0.0.1");
    });

    test("the Caddy admin API is disabled in the generated configuration", async () => {
      const dir = await tempDir();
      const file = join(dir, "Caddyfile");
      await writeFile(
        file,
        generateCaddyfile({
          managementHost: MGMT,
          previewBaseDomain: PREVIEW_BASE,
          siteBaseDomain: SITE_BASE,
          listenAddress: "127.0.0.1",
          listenPort: ports.listen,
          tls,
        }),
      );
      const proc = Bun.spawn([CADDY as string, "adapt", "--adapter", "caddyfile", "--config", file], { stdout: "pipe", stderr: "pipe" });
      const adapted = JSON.parse(await new Response(proc.stdout).text()) as { admin?: { disabled?: boolean } };
      expect(adapted.admin?.disabled).toBe(true);
    });
  });

  describe("customer domains with the caddy provider", () => {
    const WWW = "www.cliente.mf.test";
    const APEX = "cliente.mf.test";
    let running: RunningServer;
    let caddy: CaddyProcess;
    let ports: { listen: number; ask: number; http: number; https: number };
    let adminToken: string;
    const txt = new FakeTxtVerifier();

    beforeAll(async () => {
      const [listen, ask, http, https] = (await freePorts(4)) as [number, number, number, number];
      ports = { listen, ask, http, https };
      const dataRoot = await tempDir();
      const caddyDir = await tempDir();
      const storage = join(caddyDir, "storage");
      const tls: TlsConfig = { askPort: ask, ca: "internal", httpPort: http, httpsPort: https, caddyStorage: storage };
      const config: ServerConfig = {
        mode: "static-artifact-only",
        dataRoot,
        hostLayout: "nested",
        managementHost: MGMT,
        previewBaseDomain: PREVIEW_BASE,
        siteBaseDomain: SITE_BASE,
        previewSecret: new Uint8Array(32).fill(5),
        listenAddress: "127.0.0.1",
        listenPort: listen,
        trustedProxies: [],
        tls,
        domains: { provider: "caddy", cnameTarget: `sites.${SITE_BASE}` },
      };
      const printed: string[] = [];
      running = await startServer(config, { print: (text) => printed.push(text), txtVerifier: txt });
      cleanups.push(() => running.stop());
      adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      caddy = await startCaddy(generateCaddyfile({ ...config, tls }), caddyDir, storage, https);
      cleanups.push(() => caddy.stop());
    }, 60_000);

    const https = (name: string, init: Omit<Parameters<typeof request>[0], "port" | "name" | "ca"> = {}) => request({ port: ports.https, name, ca: caddy.root, ...init });
    const json = (value: unknown, headers: Record<string, string>) => ({
      headers: { ...headers, "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(value)),
    });
    const ask = async (name: string) => (await fetch(`http://127.0.0.1:${ports.ask}/ask?domain=${encodeURIComponent(name)}`)).status;

    test("a customer's host gets a certificate only after the proof, then serves the site over HTTPS; the secondary redirects", async () => {
      const created = await https(MGMT, { method: "POST", path: "/v1/projects", headers: { authorization: `Bearer ${adminToken}` } });
      const project = JSON.parse(created.text) as { id: string; token: string };
      const bearer = { authorization: `Bearer ${project.token}` };
      const encoded = encodeArtifactUpload({ "index.html": "<h1>customer site</h1>" });
      await https(MGMT, {
        method: "POST",
        path: `/v1/projects/${project.id}/artifacts`,
        headers: { ...bearer, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(encoded.contentLength) },
        body: encoded.body,
      });
      await https(MGMT, { method: "POST", path: `/v1/projects/${project.id}/previews`, ...json({ digest: encoded.digest, ttlSeconds: 120 }, bearer) });
      expect((await https(MGMT, { method: "POST", path: `/v1/projects/${project.id}/publish`, ...json({ digest: encoded.digest, expectedCurrentDigest: null }, bearer) })).status).toBe(200);

      const domainsPath = `/v1/projects/${project.id}/domains`;
      const add = async (hostname: string) => {
        const reply = await https(MGMT, { method: "POST", path: domainsPath, ...json({ hostname }, bearer) });
        expect(reply.status).toBe(201);
        const record = (JSON.parse(reply.text) as { dnsInstructions: Array<{ type: string; value: string }> }).dnsInstructions.find((i) => i.type === "TXT") as { value: string };
        return record.value.replace("mf-verify=", "");
      };
      const verify = async (hostname: string) => (JSON.parse((await https(MGMT, { method: "POST", path: `${domainsPath}/${hostname}/verify`, headers: bearer })).text) as { state: string }).state;

      // Claimed but unproven: no certificate, so no handshake.
      const wwwToken = await add(WWW);
      expect(await ask(WWW)).toBe(403);
      await expect(https(WWW)).rejects.toThrow();

      txt.publish(WWW, wwwToken);
      expect(await verify(WWW)).toBe("active");
      expect(await ask(WWW)).toBe(200);
      const live = await https(WWW);
      expect([live.status, live.text]).toEqual([200, "<h1>customer site</h1>"]);
      expect(live.headers["strict-transport-security"]).toBe("max-age=31536000");
      expect(live.headers["set-cookie"]).toBeUndefined();

      // The apex is a secondary domain: its certificate is issued too, and it answers 308 to the primary.
      const apexToken = await add(APEX);
      txt.publish(APEX, apexToken);
      await Bun.sleep(5_100); // the manual-verification throttle
      expect(await verify(APEX)).toBe("active");
      const redirect = await https(APEX, { path: "/page?x=1" });
      expect([redirect.status, redirect.headers["location"]]).toEqual([308, `https://${WWW}/page?x=1`]);

      // A name nobody claimed, and the management surface on the customer's host, are still refused.
      await expect(https("www.unclaimed.mf.test")).rejects.toThrow();
      const probe = await https(WWW, { path: "/v1/projects", headers: { authorization: `Bearer ${adminToken}` } });
      expect(probe.status).toBe(404);

      // Removing the domain ends the approval.
      expect((await https(MGMT, { method: "DELETE", path: `${domainsPath}/${APEX}`, headers: bearer })).status).toBe(204);
      expect(await ask(APEX)).toBe(403);
    }, 90_000);
  });

  describe("forwarded client address", () => {
    let caddy: CaddyProcess;
    let httpsPort: number;
    let upstream: ReturnType<typeof Bun.serve>;
    let askServer: ReturnType<typeof Bun.serve>;

    beforeAll(async () => {
      const [listen, ask, http, https] = (await freePorts(4)) as [number, number, number, number];
      httpsPort = https;
      // Stand-ins for ManyForge: an upstream that echoes what it receives, and an ask that approves.
      upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: listen,
        fetch: (req) =>
          Response.json({
            peer: upstream.requestIP(req)?.address,
            host: req.headers.get("host"),
            xff: req.headers.get("x-forwarded-for"),
            proto: req.headers.get("x-forwarded-proto"),
            xfh: req.headers.get("x-forwarded-host"),
          }),
      });
      askServer = Bun.serve({ hostname: "127.0.0.1", port: ask, fetch: () => new Response(null, { status: 200 }) });
      cleanups.push(async () => {
        await upstream.stop(true);
        await askServer.stop(true);
      });
      const dir = await tempDir();
      const storage = join(dir, "storage");
      const tls: TlsConfig = { askPort: ask, ca: "internal", httpPort: http, httpsPort: https, caddyStorage: storage };
      caddy = await startCaddy(
        generateCaddyfile({
          managementHost: MGMT,
          previewBaseDomain: PREVIEW_BASE,
          siteBaseDomain: SITE_BASE,
          listenAddress: "127.0.0.1",
          listenPort: listen,
          tls,
        }),
        dir,
        storage,
        https,
      );
      cleanups.push(() => caddy.stop());
    }, 60_000);

    test("the upstream sees Caddy as the peer, the real client in X-Forwarded-For, and a client-chosen value is replaced", async () => {
      const reply = await request({
        port: httpsPort,
        name: MGMT,
        ca: caddy.root,
        headers: { "x-forwarded-for": "6.6.6.6", "x-forwarded-proto": "http", "x-forwarded-host": "evil.example" },
      });
      const seen = JSON.parse(reply.text) as Record<string, string>;
      expect(seen.peer).toBe("127.0.0.1"); // the address MANYFORGE_TRUSTED_PROXIES must contain
      expect(seen.host).toBe(MGMT); // the original Host reaches ManyForge's host routing
      expect(seen.xff).toBe("127.0.0.1"); // the connecting client, not the spoofed 6.6.6.6
      expect(seen.proto).toBe("https");
      expect(seen.xfh).toBe(MGMT);
    }, 60_000);

    test("a client at another loopback address is what X-Forwarded-For carries, not Caddy's own address", async () => {
      // Caddy connects to the upstream from 127.0.0.1 (the peer); this client connects from 127.0.0.2.
      const reply = await request({ port: httpsPort, name: MGMT, ca: caddy.root, localAddress: "127.0.0.2" });
      const seen = JSON.parse(reply.text) as Record<string, string>;
      expect(seen.peer).toBe("127.0.0.1");
      expect(seen.xff).toBe("127.0.0.2");
    }, 60_000);

    test("Caddy's error logs do not contain preview tokens, in the URI or in a Referer", async () => {
      const token = "mf-secret-token-0123456789abcdef";
      await upstream.stop(true); // every proxied request now fails and Caddy logs the error
      const reply = await request({
        port: httpsPort,
        name: MGMT,
        ca: caddy.root,
        path: `/index.html?a=1&mf_token=${token}`,
        headers: { referer: `https://x.example/?mf_token=${token}`, cookie: `__Host-mf_preview=${token}`, authorization: `Bearer ${token}` },
      });
      expect(reply.status).toBe(502);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !caddy.log().includes("connection refused")) await Bun.sleep(50);
      // The error really was logged (otherwise the assertion below would prove nothing)...
      expect(caddy.log()).toContain("connection refused");
      expect(caddy.log()).toContain("http.log.error");
      // ...without the credential, wherever it travelled.
      expect(caddy.log()).not.toContain(token);
      expect(caddy.log()).not.toContain("mf_token");
    }, 60_000);
  });
});
