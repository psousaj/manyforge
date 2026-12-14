import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectSiteLabel } from "@manyforge/gateway";
import { generateCaddyfile, HSTS_VALUE, tlsWarnings } from "./caddyfile";
import { ASK_LISTEN_ADDRESS, createAskHandler, createCertificateDecider } from "./certificate-ask";
import { ConfigError, loadConfig, type ServerConfig, type TlsConfig } from "./config";
import { startServer } from "./server";
import { api, call, createProject, MGMT, NOW, PREVIEW_BASE, setup, SITE_BASE, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const BASE_ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
};
const TLS_ENV = {
  ...BASE_ENV,
  MANYFORGE_TLS_ASK_PORT: "8081",
  MANYFORGE_TLS_ACME_EMAIL: "ops@example.com",
};

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("TLS configuration", () => {
  test("is absent unless configured, and fully defaulted when configured", () => {
    expect(loadConfig(BASE_ENV).tls).toBeUndefined();
    expect(loadConfig(TLS_ENV).tls).toEqual({
      askPort: 8081,
      ca: "letsencrypt",
      acmeEmail: "ops@example.com",
      httpPort: 80,
      httpsPort: 443,
    });
    expect(
      loadConfig({
        ...BASE_ENV,
        MANYFORGE_TLS_ASK_PORT: "9",
        MANYFORGE_TLS_CA: "internal",
        MANYFORGE_TLS_HTTP_PORT: "8000",
        MANYFORGE_TLS_HTTPS_PORT: "8443",
        MANYFORGE_TLS_CADDY_STORAGE: "/var/lib/caddy-manyforge",
      }).tls,
    ).toEqual({ askPort: 9, ca: "internal", httpPort: 8000, httpsPort: 8443, caddyStorage: "/var/lib/caddy-manyforge" });
  });

  test("any TLS setting needs the ask port; values are validated and never echoed", () => {
    expect(problems({ ...BASE_ENV, MANYFORGE_TLS_CA: "internal" })).toContain(
      "MANYFORGE_TLS_ASK_PORT is required when any MANYFORGE_TLS_* setting is used",
    );
    const bad = problems({
      ...BASE_ENV,
      MANYFORGE_TLS_ASK_PORT: "0",
      MANYFORGE_TLS_CA: "zerossl-secret-ish",
      MANYFORGE_TLS_ACME_EMAIL: "not an email\nadmin off",
      MANYFORGE_TLS_CADDY_STORAGE: '/x"; }\nadmin 0.0.0.0:2019 {',
      MANYFORGE_TLS_HTTP_PORT: "443",
    });
    expect(bad.join("\n")).not.toContain("zerossl-secret-ish");
    expect(bad.join("\n")).not.toContain("admin off");
    expect(bad).toContain("MANYFORGE_TLS_ASK_PORT must be an integer from 1 to 65535");
    expect(bad).toContain("MANYFORGE_TLS_CA must be one of: letsencrypt, letsencrypt-staging, internal");
    expect(bad).toContain("MANYFORGE_TLS_ACME_EMAIL must be a plain email address");
    expect(bad).toContain("MANYFORGE_TLS_CADDY_STORAGE must be a normalized absolute path of [A-Za-z0-9._/-]");
    expect(bad).toContain("MANYFORGE_TLS_HTTP_PORT and MANYFORGE_TLS_HTTPS_PORT must differ");
  });

  test("the Let's Encrypt CAs need an account email; the internal CA does not", () => {
    const { MANYFORGE_TLS_ACME_EMAIL: _unused, ...noEmail } = TLS_ENV;
    expect(problems(noEmail)).toContain("MANYFORGE_TLS_ACME_EMAIL is required for the Let's Encrypt CAs");
    expect(problems({ ...noEmail, MANYFORGE_TLS_CA: "letsencrypt-staging" })).toContain(
      "MANYFORGE_TLS_ACME_EMAIL is required for the Let's Encrypt CAs",
    );
    expect(loadConfig({ ...noEmail, MANYFORGE_TLS_CA: "internal" }).tls?.ca).toBe("internal");
  });

  test("the upstream listener must be exactly 127.0.0.1 or ::1 and must not share the ask port", () => {
    // Other 127.x addresses are refused: the kernel gives Caddy's connection the source 127.0.0.1
    // whatever 127.x address it dials, so a trusted proxy equal to the listen address would not
    // be the peer's address.
    for (const address of ["0.0.0.0", "10.0.0.5", "::", "2001:db8::1", "127.0.0.2", "127.5.5.5", "::ffff:127.0.0.1", "0:0:0:0:0:0:0:1"]) {
      expect(problems({ ...TLS_ENV, MANYFORGE_LISTEN_ADDRESS: address })).toContain(
        'MANYFORGE_LISTEN_ADDRESS must be exactly "127.0.0.1" or "::1" when TLS is configured',
      );
    }
    expect(loadConfig({ ...TLS_ENV, MANYFORGE_LISTEN_ADDRESS: "::1" }).listenAddress).toBe("::1");
    expect(loadConfig({ ...TLS_ENV, MANYFORGE_LISTEN_ADDRESS: "127.0.0.1" }).listenAddress).toBe("127.0.0.1");
    expect(problems({ ...TLS_ENV, MANYFORGE_TLS_ASK_PORT: "8080" })).toContain(
      "MANYFORGE_TLS_ASK_PORT must differ from MANYFORGE_LISTEN_PORT",
    );
    // Without TLS the listener address stays the operator's decision.
    expect(loadConfig({ ...BASE_ENV, MANYFORGE_LISTEN_ADDRESS: "0.0.0.0" }).listenAddress).toBe("0.0.0.0");
  });

  test("with ManyForge Auth, Caddy's connecting address must be a trusted proxy", () => {
    const withAuth = {
      ...TLS_ENV,
      MANYFORGE_AUTH_DATABASE_URL: "postgres://admin:pw@127.0.0.1:5432/postgres",
      MANYFORGE_AUTH_KEY: "cd".repeat(32),
    };
    const message =
      "MANYFORGE_TRUSTED_PROXIES must include the MANYFORGE_LISTEN_ADDRESS (the address Caddy connects from) when TLS and ManyForge Auth are configured";
    expect(problems(withAuth)).toContain(message);
    expect(problems({ ...withAuth, MANYFORGE_TRUSTED_PROXIES: "::1" })).toContain(message);
    expect(loadConfig({ ...withAuth, MANYFORGE_TRUSTED_PROXIES: "127.0.0.1" }).tls?.askPort).toBe(8081);
    expect(
      loadConfig({ ...withAuth, MANYFORGE_LISTEN_ADDRESS: "::1", MANYFORGE_TRUSTED_PROXIES: "10.1.1.1,::1" }).tls?.askPort,
    ).toBe(8081);
  });
});

describe("certificate decisions (Caddy on-demand ask)", () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  async function fixture() {
    env = await setup();
    const { id } = await createProject(env);
    const upload = encodeArtifactUpload({ "index.html": "<h1>hi</h1>" });
    const up = await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, {
      method: "POST",
      body: upload.body,
      headers: { "content-type": "application/vnd.manyforge.artifact.v1", "content-length": String(upload.contentLength) },
      token: env.adminToken,
    });
    expect(up.status).toBe(201);
    const create = async (ttlSeconds: number, slug?: string) => {
      const made = await api(env.server, `/v1/projects/${id}/previews`, env.adminToken, "POST", {
        digest: upload.digest,
        ttlSeconds,
        ...(slug !== undefined ? { slug } : {}),
      });
      expect(made.status).toBe(201);
      return { id: made.json.previewId as string, host: new URL(made.json.url).host };
    };
    return { id, site: `${projectSiteLabel(id)}.${SITE_BASE}`, create, digest: upload.digest };
  }

  test("approves exactly the names ManyForge serves", async () => {
    const f = await fixture();
    const live = await f.create(60);
    const slugged = await f.create(60, "client-preview");
    const decide = env.server.decideCertificate;
    expect(decide(MGMT)).toEqual({ allow: true, kind: "management" });
    expect(decide(f.site)).toEqual({ allow: true, kind: "site" });
    expect(decide(live.host)).toEqual({ allow: true, kind: "preview" });
    expect(decide(slugged.host)).toEqual({ allow: true, kind: "preview" });
    // A project without a release still has a site host (auth lives there), so it still qualifies.
    expect(decide(f.site).allow).toBe(true);
  });

  test("a preview stops qualifying when it expires or is deleted, never before", async () => {
    const f = await fixture();
    const short = await f.create(30);
    const deleted = await f.create(600);
    expect(env.server.decideCertificate(short.host).allow).toBe(true);
    env.clock.now = NOW + 29_999;
    expect(env.server.decideCertificate(short.host).allow).toBe(true);
    env.clock.now = NOW + 30_000;
    expect(env.server.decideCertificate(short.host).allow).toBe(false);
    expect(env.server.decideCertificate(deleted.host).allow).toBe(true);
    const removed = await api(env.server, `/v1/projects/${f.id}/previews/${deleted.id}`, env.adminToken, "DELETE");
    expect(removed.status).toBe(204);
    expect(env.server.decideCertificate(deleted.host).allow).toBe(false);
  });

  test("refuses unknown projects, unknown previews and every other name", async () => {
    const f = await fixture();
    const live = await f.create(60);
    const decide = env.server.decideCertificate;
    const unknownProject = `prj-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.${SITE_BASE}`;
    const unknownPreview = `${"0".repeat(32)}.preview.${PREVIEW_BASE}`;
    const refused = [
      unknownProject,
      unknownPreview,
      "unknown.example",
      "example.com",
      "",
      SITE_BASE, // the base domains themselves are not served
      PREVIEW_BASE,
      `preview.${PREVIEW_BASE}`,
      `x.${MGMT}`, // only the exact management host
      `${MGMT}.evil.example`,
      `evil${MGMT}`,
      `${f.site}.evil.example`, // suffix tricks
      `evil.${f.site}`,
      `a.${live.host}`,
      `${live.host}.evil.example`,
      `${live.host.replace(".preview.", ".sites.")}`,
      `*.${SITE_BASE}`, // wildcards
      `*.preview.${PREVIEW_BASE}`,
      `prj-x.${SITE_BASE}`, // wrong label shapes
      `${f.site.replace("prj-", "prj_")}`,
      `${"0".repeat(31)}.preview.${PREVIEW_BASE}`,
      `${"g".repeat(32)}.preview.${PREVIEW_BASE}`,
      "127.0.0.1", // IP literals (a client sending no SNI)
      "[::1]",
      "::1",
      "localhost",
    ];
    for (const name of refused) expect({ name, allow: decide(name).allow }).toEqual({ name, allow: false });
  });

  test("a host with a port, a trailing dot, whitespace, control bytes or non-ASCII is refused, case is not", async () => {
    const f = await fixture();
    const live = await f.create(60);
    const decide = env.server.decideCertificate;
    for (const good of [MGMT, f.site, live.host]) {
      expect(decide(good).allow).toBe(true);
      expect(decide(good.toUpperCase()).allow).toBe(true); // hosts are case-insensitive, like the gateways
      for (const bad of [
        `${good}:443`,
        `${good}:`,
        `${good}.`,
        ` ${good}`,
        `${good} `,
        `${good}\n`,
        `${good}\0`,
        `${good}\t`,
        `${good}/`,
        `${good}/x`,
        `${good}?x=1`,
        `${good}#x`,
        `user@${good}`,
        `${good}%00`,
        `.${good}`,
        good.replace(".", ".."),
        good.replace(/[a-z]/, "ａ"), // fullwidth letter
        good.replace(/[a-z]/, "а"), // Cyrillic homoglyph
        `${good}​`,
      ]) {
        expect({ bad, allow: decide(bad).allow }).toEqual({ bad, allow: false });
      }
    }
    // An IDN reaches Caddy as punycode and matches nothing; its Unicode form is refused outright.
    expect(decide(`bücher.${SITE_BASE}`).allow).toBe(false);
    expect(decide(`xn--bcher-kva.${SITE_BASE}`).allow).toBe(false);
    expect(decide("a".repeat(300)).allow).toBe(false);
    expect(decide(undefined as unknown as string).allow).toBe(false);
  });

  test("a deleted-and-recreated world is not remembered: only current state decides", async () => {
    const f = await fixture();
    const decide = createCertificateDecider({
      managementHost: MGMT,
      previewBaseDomain: PREVIEW_BASE,
      siteBaseDomain: SITE_BASE,
      projects: { projectExists: (id) => id === "prj_11111111-1111-4111-8111-111111111111" },
      previews: { resolve: () => undefined },
    });
    expect(decide(`prj-11111111-1111-4111-8111-111111111111.${SITE_BASE}`)).toEqual({ allow: true, kind: "site" });
    expect(decide(f.site).allow).toBe(false);
  });
});

describe("ask endpoint", () => {
  const PORT = 18_081;
  const allowOnly = (allowed: string) =>
    createAskHandler({ port: PORT, decide: (name) => (name === allowed ? { allow: true, kind: "site" } : { allow: false }) });
  const ask = (handler: (request: Request) => Response, path: string, init: RequestInit & { host?: string } = {}) => {
    const { host = `${ASK_LISTEN_ADDRESS}:${PORT}`, ...rest } = init;
    return handler(new Request(`http://${ASK_LISTEN_ADDRESS}:${PORT}${path}`, { ...rest, headers: { host, ...(rest.headers as object) } }));
  };

  test("answers 200 to an approved name and 403 to any other", () => {
    const handler = allowOnly("ok.example");
    expect(ask(handler, "/ask?domain=ok.example").status).toBe(200);
    expect(ask(handler, "/ask?domain=no.example").status).toBe(403);
    expect(ask(handler, "/ask?domain=").status).toBe(403);
    expect(ask(handler, "/ask?domain=ok.example").headers.get("cache-control")).toBe("no-store");
  });

  test("anything but one `domain` parameter on GET /ask is refused", () => {
    const handler = allowOnly("ok.example");
    expect(ask(handler, "/ask").status).toBe(400);
    expect(ask(handler, "/ask?domain=ok.example&domain=ok.example").status).toBe(400);
    expect(ask(handler, "/ask?domain=ok.example&x=1").status).toBe(400);
    expect(ask(handler, "/ask?host=ok.example").status).toBe(400);
    expect(ask(handler, "/ask/?domain=ok.example").status).toBe(404);
    expect(ask(handler, "/?domain=ok.example").status).toBe(404);
    expect(ask(handler, "/ask?domain=ok.example", { method: "POST", body: "x" }).status).toBe(405);
    expect(ask(handler, "/ask?domain=ok.example", { method: "DELETE" }).status).toBe(405);
  });

  test("a request that does not name the loopback address and port in Host is refused (DNS rebinding)", () => {
    const handler = allowOnly("ok.example");
    for (const host of ["evil.example", "evil.example:18081", "127.0.0.1", "127.0.0.1:1", "localhost:18081", "127.0.0.1.evil.example:18081"]) {
      expect(ask(handler, "/ask?domain=ok.example", { host }).status).toBe(403);
    }
    expect(ask(handler, "/ask?domain=ok.example", { host: "127.0.0.1:18081" }).status).toBe(200);
  });
});

const TLS: TlsConfig = { askPort: 9101, ca: "letsencrypt", acmeEmail: "ops@example.com", httpPort: 80, httpsPort: 443 };
const GEN = {
  managementHost: "manage.forge.example",
  previewBaseDomain: "forge-previews.example",
  siteBaseDomain: "forge-sites.example",
  listenAddress: "127.0.0.1",
  listenPort: 9100,
  tls: TLS,
};

describe("generateCaddyfile", () => {
  test("production Let's Encrypt: on-demand TLS behind the loopback ask, proxy to the loopback listener", () => {
    const out = generateCaddyfile(GEN);
    expect(out).toContain("\tadmin off\n");
    expect(out).toContain("\temail ops@example.com\n");
    expect(out).toContain("\tacme_ca https://acme-v02.api.letsencrypt.org/directory\n");
    expect(out).toContain("ask http://127.0.0.1:9101/ask");
    expect(out).toContain("reverse_proxy 127.0.0.1:9100 {");
    expect(out).toContain("@managed host manage.forge.example *.preview.forge-previews.example *.forge-sites.example");
    expect(out).toContain("\ttls {\n\t\ton_demand\n\t}");
    expect(out).toContain("handle {\n\t\trespond 404\n\t}");
    expect(out).toContain("http:// {\n\tredir https://{host}{uri} 308\n}");
    expect(out).not.toContain("local_certs");
    expect(out).not.toContain("http_port"); // defaults are not restated
    expect(out).not.toContain("https_port");
    expect(out).not.toContain("storage ");
  });

  test("the admin API is off, no access log exists, Caddy's own logs drop URIs and headers, and the Caddyfile holds no secret", () => {
    for (const ca of ["letsencrypt", "letsencrypt-staging", "internal"] as const) {
      const out = generateCaddyfile({ ...GEN, tls: { ...TLS, ca } });
      expect(out).toMatch(/^\tadmin off$/m);
      expect(out).not.toMatch(/admin\s+(?!off)/);
      // Preview URLs carry ?mf_token= credentials: the only `log` block is the global filter that
      // deletes the request URI and headers, and the site block has no log directive (no access log).
      expect(out.match(/\blog\b/g)).toHaveLength(1);
      expect(out).toContain(
        "\tlog {\n\t\tformat filter {\n\t\t\twrap json\n\t\t\tfields {\n\t\t\t\trequest>uri delete\n\t\t\t\trequest>headers delete\n\t\t\t}\n\t\t}\n\t}\n",
      );
      expect(out.slice(out.indexOf("https:// {"))).not.toMatch(/\blog\b/);
      expect(out).not.toMatch(/secret|key|password|token/i);
    }
  });

  test("CA variants: staging directory, internal CA that never touches the host trust store", () => {
    expect(generateCaddyfile({ ...GEN, tls: { ...TLS, ca: "letsencrypt-staging" } })).toContain(
      "acme_ca https://acme-staging-v02.api.letsencrypt.org/directory",
    );
    const internal = generateCaddyfile({ ...GEN, tls: { askPort: 9101, ca: "internal", httpPort: 80, httpsPort: 443 } });
    expect(internal).toContain("\tlocal_certs\n\tskip_install_trust\n");
    expect(internal).not.toContain("acme_ca");
    expect(internal).not.toContain("email");
  });

  test("non-default ports and storage are emitted; IPv6 upstreams are bracketed", () => {
    const out = generateCaddyfile({
      ...GEN,
      listenAddress: "::1",
      tls: { ...TLS, httpPort: 8000, httpsPort: 8443, caddyStorage: "/var/lib/caddy-manyforge" },
    });
    expect(out).toContain("\thttp_port 8000\n\thttps_port 8443\n");
    expect(out).toContain('\tstorage file_system "/var/lib/caddy-manyforge"\n');
    expect(out).toContain("reverse_proxy [::1]:9100 {");
    // The redirect keeps a non-default HTTPS port; the default one is not restated.
    expect(out).toContain("redir https://{host}:8443{uri} 308");
    expect(generateCaddyfile(GEN)).toContain("redir https://{host}{uri} 308");
  });

  test("warns when a Let's Encrypt CA is combined with non-default ports", () => {
    expect(tlsWarnings({ ca: "letsencrypt", httpPort: 80, httpsPort: 443 })).toEqual([]);
    expect(tlsWarnings({ ca: "internal", httpPort: 8000, httpsPort: 8443 })).toEqual([]);
    for (const ca of ["letsencrypt", "letsencrypt-staging"] as const) {
      for (const ports of [{ httpPort: 8000, httpsPort: 443 }, { httpPort: 80, httpsPort: 8443 }, { httpPort: 8000, httpsPort: 8443 }]) {
        const warnings = tlsWarnings({ ca, ...ports });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("Let's Encrypt validates only on ports 80 and 443");
      }
    }
  });

  test("HSTS is host-only: no includeSubDomains, no preload", () => {
    expect(HSTS_VALUE).toBe("max-age=31536000");
    const out = generateCaddyfile(GEN);
    expect(out).toContain('Strict-Transport-Security "max-age=31536000"');
    expect(out).not.toMatch(/includeSubDomains|preload/i);
    expect(out).toContain("-Server");
  });

  test("rejects any value that could add or alter a directive", () => {
    const hostile = [
      { ...GEN, managementHost: "a.example\n\tadmin 0.0.0.0:2019" },
      { ...GEN, previewBaseDomain: "x.example {" },
      { ...GEN, siteBaseDomain: "x.example}" },
      { ...GEN, siteBaseDomain: "*.example" },
      { ...GEN, listenAddress: "127.0.0.1\nadmin :2019" },
      { ...GEN, listenAddress: "localhost" },
      { ...GEN, listenPort: 0 },
      { ...GEN, listenPort: 1.5 },
      { ...GEN, tls: { ...TLS, askPort: 70_000 } },
      { ...GEN, tls: { ...TLS, acmeEmail: "a@b.example\nadmin off" } },
      { ...GEN, tls: { ...TLS, caddyStorage: '/x" {' } },
      { ...GEN, tls: { ...TLS, caddyStorage: "relative" } },
    ];
    for (const config of hostile) expect(() => generateCaddyfile(config)).toThrow(TypeError);
  });

  test("the generated site covers the configured domains and nothing else", () => {
    const out = generateCaddyfile(GEN);
    const hosts = /@managed host (.*)\n/.exec(out)?.[1]?.split(" ");
    expect(hosts).toEqual(["manage.forge.example", "*.preview.forge-previews.example", "*.forge-sites.example"]);
  });
});

describe("startServer ask listener", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function freePort(): Promise<number> {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port as number;
    await probe.stop(true);
    return port;
  }

  async function config(): Promise<ServerConfig> {
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "manyforge-tls-")));
    await chmod(dataRoot, 0o700);
    dirs.push(dataRoot);
    return { ...loadConfig(TLS_ENV), dataRoot, listenPort: 0, tls: { ...TLS, askPort: await freePort() } };
  }

  test("answers on loopback only, decides from live state, and goes away with the server", async () => {
    const cfg = await config();
    const askPort = (cfg.tls as TlsConfig).askPort;
    const printed: string[] = [];
    const running = await startServer(cfg, { print: (text) => printed.push(text) });
    try {
      const adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      const askUrl = (name: string) => `http://127.0.0.1:${askPort}/ask?domain=${encodeURIComponent(name)}`;
      const origin = `http://127.0.0.1:${running.port}`;
      const via = (host: string, path: string, init: RequestInit = {}) =>
        fetch(`${origin}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as object), host } });

      expect((await fetch(askUrl("manage.forge.example"))).status).toBe(200);
      expect((await fetch(askUrl("unknown.example"))).status).toBe(403);
      expect((await fetch(askUrl("manage.forge.example:443"))).status).toBe(403);

      const created = await via("manage.forge.example", "/v1/projects", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const project = (await created.json()) as { id: string };
      const site = `${projectSiteLabel(project.id)}.forge-sites.example`;
      expect((await fetch(askUrl(site))).status).toBe(200);

      // The ask path is not part of the public listener, whatever Host a client sends.
      for (const host of ["manage.forge.example", site, "127.0.0.1"]) {
        expect((await via(host, "/ask?domain=manage.forge.example")).status).toBeOneOf([401, 404]);
      }
    } finally {
      await running.stop();
    }
    await expect(fetch(`http://127.0.0.1:${askPort}/ask?domain=x`)).rejects.toThrow();
  });

  test("a taken ask port fails the start cleanly and leaves nothing listening", async () => {
    const cfg = await config();
    const listenPort = await freePort();
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
    try {
      const busy = { ...cfg, listenPort, tls: { ...(cfg.tls as TlsConfig), askPort: taken.port as number } };
      const printed: string[] = [];
      await expect(startServer(busy, { print: (text) => printed.push(text) })).rejects.toThrow();
      // The public listener, which was bound before the ask listener failed, is gone again...
      await expect(fetch(`http://127.0.0.1:${listenPort}/`)).rejects.toThrow();
      // ...no admin token was created or shown for a server that never came up...
      expect(printed).toEqual([]);
      // ...and the only thing still on the busy port is the other process that owns it.
      expect(await (await fetch(`http://127.0.0.1:${taken.port}/`)).text()).toBe("x");
      // The data root is released: the same configuration starts once the port is free.
      await taken.stop(true);
      const retry = await startServer({ ...busy, tls: { ...busy.tls, askPort: await freePort() } }, { print: (text) => printed.push(text) });
      try {
        expect(retry.port).toBe(listenPort);
        expect(printed).toHaveLength(1);
      } finally {
        await retry.stop();
      }
    } finally {
      await taken.stop(true);
    }
  });

  test("without TLS configured no ask listener exists", async () => {
    const cfg = await config();
    const { tls: _tls, ...plain } = cfg;
    const running = await startServer(plain, { print: () => undefined });
    try {
      await expect(fetch(`http://127.0.0.1:${(cfg.tls as TlsConfig).askPort}/ask?domain=x`)).rejects.toThrow();
    } finally {
      await running.stop();
    }
  });
});
