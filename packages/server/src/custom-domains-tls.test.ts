/**
 * TLS side of customer domains (issue #15): which names Caddy's `ask` may approve, and the Caddyfile that proxies them.
 * With Cloudflare for SaaS the edge holds the certificate, so Caddy is never asked for a customer's name.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createCertificateDecider } from "./certificate-ask";
import { generateCaddyfile } from "./caddyfile";
import { loadConfig } from "./config";
import { FakeDomainProvider } from "./domains/testing";
import { api, createProject, MGMT, setup, type Env } from "./test-support";

const WWW = "www.cliente.com.br";
const claims = new Map<string, "verifying" | "active">();
const decide = createCertificateDecider({
  managementHost: MGMT,
  previewBaseDomain: "forge-previews.example",
  siteBaseDomain: "forge-sites.example",
  projects: { projectExists: () => false },
  previews: { resolve: () => undefined },
  customDomains: { claimState: (host) => claims.get(host) },
});

describe("ask decision for customer names (Caddy provider)", () => {
  test("approved only while a project holds the claim (verifying or active)", () => {
    claims.clear();
    expect(decide(WWW)).toEqual({ allow: false });
    claims.set(WWW, "verifying");
    expect(decide(WWW)).toEqual({ allow: true, kind: "custom" });
    claims.set(WWW, "active");
    expect(decide("WWW.Cliente.COM.br")).toEqual({ allow: true, kind: "custom" });
    claims.delete(WWW);
    expect(decide(WWW)).toEqual({ allow: false });
  });

  test("the usual shape guards still apply: ports, wildcards, trailing dots, unicode, controls, overlong names", () => {
    claims.set("*.cliente.com.br", "active");
    claims.set(`${WWW}:443`, "active");
    claims.set(`${WWW}.`, "active");
    claims.set("mañanas.example.org", "active");
    for (const name of ["*.cliente.com.br", `${WWW}:443`, `${WWW}.`, "mañanas.example.org", `${WWW}\n`, "a".repeat(254), "", `-${WWW}`]) {
      expect(decide(name)).toEqual({ allow: false });
    }
    claims.clear();
  });

  test("without the customer-domain hook nothing custom is ever approved", () => {
    const plain = createCertificateDecider({
      managementHost: MGMT,
      previewBaseDomain: "forge-previews.example",
      siteBaseDomain: "forge-sites.example",
      projects: { projectExists: () => false },
      previews: { resolve: () => undefined },
    });
    claims.set(WWW, "active");
    expect(plain(WWW)).toEqual({ allow: false });
    claims.clear();
  });
});

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) await env.cleanup();
  env = undefined;
});

async function claim(e: Env, hostname: string) {
  const { id, token } = await createProject(e);
  const added = await api(e.server, `/v1/projects/${id}/domains`, token, "POST", { hostname });
  const txt = added.json.dnsInstructions.find((i: any) => i.type === "TXT").value.replace("mf-verify=", "");
  e.domains!.verifier.publish(hostname, txt);
  e.clock.now += 6_000;
  return { id, token, verify: () => api(e.server, `/v1/projects/${id}/domains/${hostname}/verify`, token, "POST") };
}

describe("the server's decision follows the provider", () => {
  test("caddy: approved from the proof on, refused before, after removal, and for a claim lost to another project", async () => {
    const provider = new FakeDomainProvider("caddy");
    provider.initial = { status: "active", sslStatus: "active" };
    env = await setup({ domains: { provider } });
    expect(env.server.decideCertificate(WWW)).toEqual({ allow: false });
    const a = await claim(env, WWW);
    expect(env.server.decideCertificate(WWW)).toEqual({ allow: false }); // pending: no proof yet
    expect((await a.verify()).json.state).toBe("active");
    expect(env.server.decideCertificate(WWW)).toEqual({ allow: true, kind: "custom" });
    expect(env.server.decideCertificate("www.other.com.br")).toEqual({ allow: false });
    await api(env.server, `/v1/projects/${a.id}/domains/${WWW}`, a.token, "DELETE");
    expect(env.server.decideCertificate(WWW)).toEqual({ allow: false });
  });

  test("cloudflare: Caddy is never asked to issue a customer's name, even when the domain is active", async () => {
    env = await setup({ domains: {} });
    const a = await claim(env, WWW);
    await a.verify();
    env.domains!.provider.set(WWW, "active", "active");
    env.clock.now += 6_000;
    expect((await a.verify()).json.state).toBe("active");
    expect(env.server.decideCertificate(WWW)).toEqual({ allow: false });
  });
});

describe("Caddyfile", () => {
  const base = {
    MANYFORGE_MODE: "static-artifact-only",
    MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
    MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
    MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
    MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
    MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
    MANYFORGE_LISTEN_PORT: "8080",
    MANYFORGE_LISTEN_ADDRESS: "127.0.0.1",
    MANYFORGE_TLS_ASK_PORT: "8081",
    MANYFORGE_TLS_ACME_EMAIL: "ops@forge.example",
  };
  const generate = (extra: Record<string, string> = {}) => {
    const config = loadConfig({ ...base, ...extra });
    return generateCaddyfile({ ...config, tls: config.tls! });
  };

  test("without customer domains only the managed names are proxied and everything else is an empty 404 (unchanged)", () => {
    const caddyfile = generate();
    expect(caddyfile).toContain("@managed host manage.forge.example *.preview.forge-previews.example *.forge-sites.example");
    expect(caddyfile).toContain("respond 404");
  });

  test("with the caddy provider every host that completed a handshake is proxied; no 404 catch-all and no host matcher remain", () => {
    const caddyfile = generate({ MANYFORGE_DOMAIN_PROVIDER: "caddy", MANYFORGE_DOMAIN_CNAME_TARGET: "sites.forge-sites.example" });
    expect(caddyfile).not.toContain("respond 404");
    expect(caddyfile).not.toContain("@managed");
    expect(caddyfile).toContain("reverse_proxy 127.0.0.1:8080");
    expect(caddyfile).toContain("on_demand");
    expect(caddyfile).toContain("admin off");
    // the on-demand ask is still the gate: loopback only
    expect(caddyfile).toContain("ask http://127.0.0.1:8081/ask");
  });
});
