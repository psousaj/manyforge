/**
 * Documentation of customer domains (issue #15) against what the code does: the agent guide, the pages served at /docs, the
 * English docs, the deployment files and the settings all have to agree. A doc that names a route, tool, error code or
 * variable that does not exist (or omits one that does) fails here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AGENT_GUIDE } from "@manyforge/mcp-tools";
import { DOMAIN_ENV_NAMES } from "./config";
import { APEX_NOTE } from "./domains/view";
import { api, call, createProject, MGMT, setup, type Env } from "./test-support";

const repo = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");
const API_MD = repo("docs/api.md");
const MCP_MD = repo("docs/mcp.md");
const TLS_MD = repo("docs/tls.md");
const THREAT_MD = repo("docs/threat-model.md");
const DEPLOY_MD = repo("docs/deploy-docker.md");
const ADR = repo("docs/adr/0013-custom-domains.md");
const COMPOSE = repo("docker-compose.coolify.yml");

const TOOLS = ["add_domain", "verify_domain", "get_domains", "get_domain", "remove_domain"];
const ERROR_CODES = ["invalid_hostname", "reserved_hostname", "domain_taken", "domain_limit", "primary_exists", "primary_in_use", "domain_not_found", "domains_unavailable"];
const FAILURES = ["verification_expired", "activation_timeout", "dns_moved", "provider_blocked", "claimed_elsewhere"];
const STATES = ["pending_verification", "verifying", "active", "failed"];

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) await env.cleanup();
  env = undefined;
});

describe("the agent guide", () => {
  test("tells the flow in order and forbids announcing a domain before it is active", () => {
    const section = AGENT_GUIDE.slice(AGENT_GUIDE.indexOf("## Custom domains"), AGENT_GUIDE.indexOf("## Environment variables"));
    expect(section.length).toBeGreaterThan(1500);
    const order = ["`add_domain`", "**TXT**", "**CNAME**", "`verify_domain`", "`state` is `active`", "`url` is present"].map((needle) => section.indexOf(needle));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order]).toEqual([...order].sort((a, b) => a - b));
    expect(section).toContain("Never tell the customer the domain is live");
    expect(section).toContain("`www` host");
    expect(section).toContain("**primary**");
    expect(section).toContain("`308`");
    expect(section).toContain("CNAME flattening");
    expect(section).toContain("redirect the apex");
    expect(section).toContain("`authCallbackUrls`");
    expect(section).toContain("remove_domain");
  });

  test("names every domain tool, lists remove_domain among the destructive ones, and explains every error and failure code", () => {
    for (const tool of TOOLS) expect([tool, AGENT_GUIDE.includes(`\`${tool}\``)]).toEqual([tool, true]);
    const destructive = AGENT_GUIDE.slice(AGENT_GUIDE.indexOf("5. **Destructive tools"), AGENT_GUIDE.indexOf("6. **Log text"));
    expect(destructive).toContain("`remove_domain`");
    for (const code of [...ERROR_CODES, ...FAILURES]) expect([code, AGENT_GUIDE.includes(`\`${code}\``)]).toEqual([code, true]);
    for (const state of STATES) expect([state, AGENT_GUIDE.includes(`\`${state}\``)]).toEqual([state, true]);
  });

  test("says the same about the apex as the DNS instructions do", () => {
    expect(APEX_NOTE).toContain("CNAME flattening");
    expect(APEX_NOTE).toContain("use the www host as the primary domain and redirect the apex to it");
  });
});

describe("the served pages and the English docs", () => {
  test("/docs/api and /docs/mcp document the routes, the tools and the errors", async () => {
    env = await setup();
    const apiPage = (await call(env.server, MGMT, "/docs/api")).text.replaceAll("<code>", "`").replaceAll("</code>", "`");
    const mcpPage = (await call(env.server, MGMT, "/docs/mcp")).text.replaceAll("<code>", "`").replaceAll("</code>", "`");
    for (const route of ["POST /v1/projects/:id/domains", "GET /v1/projects/:id/domains", "GET /v1/projects/:id/domains/:hostname", "POST /v1/projects/:id/domains/:hostname/verify", "PATCH /v1/projects/:id/domains/:hostname", "DELETE /v1/projects/:id/domains/:hostname"]) {
      expect([route, apiPage.includes(`\`${route}\``)]).toEqual([route, true]);
      expect([route, API_MD.includes(`\`${route}\``)]).toEqual([route, true]);
    }
    for (const tool of TOOLS) {
      expect([tool, mcpPage.includes(`\`${tool}\``)]).toEqual([tool, true]);
      expect([tool, MCP_MD.includes(`\`${tool}\``)]).toEqual([tool, true]);
    }
    for (const code of ERROR_CODES) {
      expect([code, apiPage.includes(code)]).toEqual([code, true]);
      expect([code, API_MD.includes(code)]).toEqual([code, true]);
    }
    for (const reason of FAILURES) expect([reason, API_MD.includes(reason)]).toEqual([reason, true]);
    expect(apiPage).toContain("CNAME flattening");
    expect(API_MD).toContain("CNAME flattening");
  });

  test("every documented route exists on the server (none is an unknown route)", async () => {
    env = await setup({ domains: {} });
    const { id, token } = await createProject(env);
    const documented = [...API_MD.matchAll(/`(GET|POST|PATCH|DELETE) (\/v1\/projects\/:id\/domains[^`]*)`/g)].map((m) => [m[1] as string, m[2] as string] as const);
    // the six single routes, and the batch route (in the route table and in the batch section)
    expect(documented.filter(([, route]) => !route.endsWith("/batch")).length).toBe(6);
    expect(documented.filter(([, route]) => route === "/v1/projects/:id/domains/batch").length).toBeGreaterThanOrEqual(1);
    for (const [method, route] of documented) {
      const path = route.replace(":id", id).replace(":hostname", "www.cliente.com.br");
      const body = path.endsWith("/batch")
        ? { action: "verify", hostnames: ["www.cliente.com.br"] }
        : method === "POST" && !path.endsWith("/verify") ? { hostname: "www.cliente.com.br" } : method === "PATCH" ? { primary: true } : undefined;
      const reply = await api(env.server, path, token, method, body);
      expect([method, route, reply.json?.error?.code === "not_found"]).toEqual([method, route, false]);
    }
  });

  test("every error code the routes can return is documented", () => {
    for (const code of ["primary_required", "domain_not_active"]) expect([code, API_MD.includes(code)]).toEqual([code, true]);
  });
});

describe("settings, deployment files and the ADR agree with the configuration", () => {
  test("every domain variable is documented in the API docs and the deployment guide, and passed through by the Coolify compose file", () => {
    expect([...DOMAIN_ENV_NAMES].sort()).toEqual(["MANYFORGE_CF_API_TOKEN", "MANYFORGE_CF_ZONE_ID", "MANYFORGE_CF_ZONE_NAME", "MANYFORGE_DOMAIN_CNAME_TARGET", "MANYFORGE_DOMAIN_PROVIDER"]);
    for (const name of DOMAIN_ENV_NAMES) {
      expect([name, API_MD.includes(`\`${name}\``)]).toEqual([name, true]);
      expect([name, DEPLOY_MD.includes(`\`${name}\``)]).toEqual([name, true]);
      expect([name, new RegExp(`^\\s+${name}: "\\$\\{${name}:-\\}"`, "m").test(COMPOSE)]).toEqual([name, true]);
    }
  });

  test("the deployment guide has the owner setup: fallback origin, CNAME target, token scope and the Literal flag", () => {
    const section = DEPLOY_MD.slice(DEPLOY_MD.indexOf("## Custom domains (Cloudflare for SaaS)"), DEPLOY_MD.indexOf("## Hostnames and DNS"));
    expect(section.length).toBeGreaterThan(2000);
    for (const needle of ["Cloudflare for SaaS", "Fallback origin", "origin.pinheirodev.com.br", "sites.pinheirodev.com.br", "SSL and Certificates", "Specific zone", "Literal", "**any** `Host`", "CNAME flattening", "never deletes"]) {
      expect([needle, section.includes(needle)]).toEqual([needle, true]);
    }
    expect(DEPLOY_MD).toContain("(#custom-domains-cloudflare-for-saas)");
  });

  test("the TLS, threat-model and ADR documents cover customer domains", () => {
    expect(TLS_MD).toContain("`custom`");
    expect(TLS_MD).toContain("MANYFORGE_DOMAIN_PROVIDER=caddy");
    expect(THREAT_MD).toContain("Customer-owned domains");
    expect(THREAT_MD).not.toContain("domain ownership verification for custom domains is not implemented");
    expect(ADR.startsWith("# ADR 0013")).toBe(true);
    for (const needle of ["first proof wins", "unhealthy_since", "72 hours", "reported, never deleted", "CNAME flattening", "`308`"]) expect([needle, ADR.includes(needle)]).toEqual([needle, true]);
  });
});
