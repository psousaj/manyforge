import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AGENT_GUIDE } from "@manyforge/mcp-tools";
import { assertSafeLinks, DOCS_CSP, renderDocsMarkdown } from "./docs-site";
import { authorizedClient } from "./mcp-test-support";
import { encodeArtifactUpload } from "./upload-format";
import { api, call, createProject, FLAT_MGMT, MGMT, setup, siteHost, testMcpConfig, uploadInit, type Env } from "./test-support";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
    env = undefined;
  }
});

const PAGES = [
  ["/docs", "text/html; charset=utf-8", "ManyForge"],
  ["/docs/mcp", "text/html; charset=utf-8", "MCP: conectar e usar"],
  ["/docs/api", "text/html; charset=utf-8", "API REST"],
  ["/docs/agent-guide", "text/html; charset=utf-8", "ManyForge agent guide"],
  ["/docs/agent-guide.md", "text/markdown; charset=utf-8", "# ManyForge agent guide"],
  ["/docs/style.css", "text/css; charset=utf-8", "main{"],
] as const;

const get = (path: string, init: RequestInit = {}, host = MGMT) => call(env!.server, host, path, init);

describe("pages", () => {
  test.each(PAGES)("%s is public, %s, and needs no configuration", async (path, type, text) => {
    env = await setup(); // no operator password, no OAuth: the docs are still served
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.text).toContain(text);
    expect(res.headers.get("content-length")).toBe(String(new TextEncoder().encode(res.text).byteLength));
  });

  test("the same pages are served when the remote MCP endpoint is on", async () => {
    env = await setup({ mcp: await testMcpConfig() });
    for (const [path] of PAGES) expect([path, (await get(path)).status]).toEqual([path, 200]);
  });

  test("addresses come from configuration: the MCP URL and base URL of the management host, no placeholder left", async () => {
    env = await setup();
    for (const path of ["/docs", "/docs/mcp", "/docs/api"]) {
      const res = await get(path, { headers: { host: "evil.example", "x-forwarded-host": "evil.example" } });
      expect(res.text).not.toContain("{{");
      expect(res.text).not.toContain("evil");
    }
    const mcp = await get("/docs/mcp");
    expect(mcp.text).toContain(`https://${MGMT}/mcp`);
    expect(mcp.text).toContain(`claude mcp add --transport http manyforge https://${MGMT}/mcp`);
    expect(mcp.text).toContain('&quot;type&quot;: &quot;remote&quot;'); // the opencode example
    expect(mcp.text).toContain(`https://${MGMT}/.well-known/oauth-protected-resource/mcp`);
    expect((await get("/docs/api")).text).toContain(`BASE=https://${MGMT}`);
    expect((await get("/docs")).text).toContain('href="/docs/mcp"');
  });

  test("the flat layout serves them on its management host", async () => {
    env = await setup({ layout: "flat" });
    const res = await get("/docs/mcp", {}, FLAT_MGMT);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`https://${FLAT_MGMT}/mcp`);
  });

  test("headings have ids and the navigation marks the current page", async () => {
    env = await setup();
    const res = await get("/docs/mcp");
    expect(res.text).toMatch(/<h2 id="login-e-consentimento">/);
    expect(res.text).toMatch(/<a href="\/docs\/mcp" aria-current="page">MCP<\/a>/);
    expect(res.text).toContain('<html lang="pt-BR">');
  });

  test("/docs/ redirects to /docs, other /docs paths and non-docs paths are not documentation", async () => {
    env = await setup();
    const slash = await get("/docs/");
    expect(slash.status).toBe(308);
    expect(slash.headers.get("location")).toBe("/docs");
    for (const path of ["/docs/unknown", "/docs.html", "/docs/agent-guide.md/x", "/doc"]) {
      expect([path, (await get(path)).status]).toEqual([path, 404]);
    }
    expect((await get("/docs?x=1")).status).toBe(200); // the query is ignored
  });

  test("only GET and HEAD: HEAD has the headers and no body, other methods are 405", async () => {
    env = await setup();
    const head = await get("/docs/api", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(head.headers.get("etag")).toBe((await get("/docs/api")).headers.get("etag"));
    expect(Number(head.headers.get("content-length"))).toBeGreaterThan(1000);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await get("/docs", { method, body: method === "DELETE" ? undefined : "x" });
      expect([method, res.status]).toEqual([method, 405]);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });
});

describe("headers", () => {
  test.each(PAGES)("%s carries the security headers and the strict CSP", async (path) => {
    env = await setup();
    const res = await get(path);
    expect(res.headers.get("content-security-policy")).toBe(DOCS_CSP);
    expect(DOCS_CSP).toBe("default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("the CSP has no unsafe source and no script source at all", () => {
    expect(DOCS_CSP).not.toMatch(/unsafe|script-src|\*/);
  });

  test("no HTML page has inline script, inline style, event handlers or a remote resource", async () => {
    env = await setup();
    for (const [path, type] of PAGES) {
      if (!type.startsWith("text/html")) continue;
      const { text } = await get(path);
      expect([path, /<script/i.test(text)]).toEqual([path, false]);
      expect([path, /<style/i.test(text)]).toEqual([path, false]);
      expect([path, /\sstyle\s*=/i.test(text)]).toEqual([path, false]);
      expect([path, /\son[a-z]+\s*=/i.test(text.replace(/<code[\s\S]*?<\/code>/g, ""))]).toEqual([path, false]);
      expect([path, /<(?:iframe|object|embed|form|base)\b/i.test(text)]).toEqual([path, false]);
      const links = [...text.matchAll(/<link [^>]*href="([^"]+)"/g)].map((m) => m[1]);
      expect(links.every((href) => href?.startsWith("/docs/"))).toBe(true);
      expect(text).toContain('<link rel="stylesheet" href="/docs/style.css">');
      for (const [, href] of text.matchAll(/\b(?:href|src)="([^"]*)"/g)) expect([path, href]).toEqual([path, expect.stringMatching(/^(?:\/(?!\/)|#|https:\/\/)/)]);
    }
  });
});

describe("ETag and 304", () => {
  test.each(PAGES)("%s: a matching If-None-Match is a 304 with no body and the same headers", async (path) => {
    env = await setup();
    const first = await get(path);
    const etag = first.headers.get("etag") as string;
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await get(path, { headers: { "if-none-match": header } });
      expect([path, header, res.status]).toEqual([path, header, 304]);
      expect(res.text).toBe("");
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.get("content-security-policy")).toBe(DOCS_CSP);
      expect(res.headers.get("cache-control")).toBe("public, no-cache");
    }
    const stale = await get(path, { headers: { "if-none-match": '"0123456789abcdef0123456789abcdef"' } });
    expect(stale.status).toBe(200);
    expect(stale.text).toBe(first.text);
  });

  test("the ETag is stable across requests and servers, and differs between pages", async () => {
    env = await setup();
    const a = (await get("/docs/mcp")).headers.get("etag");
    expect((await get("/docs/mcp")).headers.get("etag")).toBe(a);
    expect((await get("/docs/api")).headers.get("etag")).not.toBe(a);
    const other = await setup({ mcp: await testMcpConfig() });
    try {
      expect((await call(other.server, MGMT, "/docs/mcp")).headers.get("etag")).toBe(a);
    } finally {
      await other.cleanup();
    }
  });

  test("a HEAD with a matching If-None-Match is a 304 too", async () => {
    env = await setup();
    const etag = (await get("/docs")).headers.get("etag") as string;
    expect((await get("/docs", { method: "HEAD", headers: { "if-none-match": etag } })).status).toBe(304);
  });
});

describe("raw HTML from the Markdown is never rendered", () => {
  test("script, event handlers, inline HTML, iframes and HTML comments are escaped or dropped", () => {
    const html = renderDocsMarkdown(
      [
        "# Title",
        "",
        "<script>alert(1)</script>",
        "",
        'text <img src=x onerror=alert(1)> and <b onclick="x()">bold</b> and <iframe src="https://evil.example"></iframe>',
        "",
        '<div style="position:fixed">block</div>',
        "",
        "<!-- comment --> <style>body{display:none}</style>",
      ].join("\n"),
    );
    expect(html).not.toMatch(/<script|<img\s|<iframe|<div|<style|<b\s|<b>/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;iframe");
    expect(html).toContain('<h1 id="title">Title</h1>');
  });

  test("a link to javascript:, data: or a protocol-relative URL fails the render (startup)", () => {
    for (const href of ["javascript:alert(1)", "data:text/html,x", "//evil.example/x", "http://insecure.example", "vbscript:x"]) {
      expect(() => renderDocsMarkdown(`[x](${href})`)).toThrow(/unsafe link/);
    }
    expect(() => renderDocsMarkdown("[a](/docs) [b](#x) [c](https://example.com/y)")).not.toThrow();
    expect(() => assertSafeLinks('<a href="javascript:1">x</a>')).toThrow();
    expect(() => assertSafeLinks("<p><script>x</script></p>")).toThrow(/raw HTML/);
  });

  test("code blocks keep markup as text", () => {
    const html = renderDocsMarkdown("```html\n<script>alert(1)</script>\n```\n\n`<b>x</b>`");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script");
    expect(html).toContain("<code>&lt;b&gt;x&lt;/b&gt;</code>");
  });

  test("the pages the server really serves contain no raw HTML from their sources", async () => {
    env = await setup();
    for (const path of ["/docs", "/docs/mcp", "/docs/api", "/docs/agent-guide"]) {
      const { text } = await get(path);
      const article = /<article>([\s\S]*)<\/article>/.exec(text)?.[1] ?? "";
      expect(article.length).toBeGreaterThan(500);
      expect(() => assertSafeLinks(article)).not.toThrow();
    }
  });
});

describe("one source of truth for the agent guide", () => {
  const sourceFile = readFileSync(fileURLToPath(new URL("../../mcp-tools/src/agent-guide.md", import.meta.url)), "utf8");

  test("get_guide, the guide resource, /docs/agent-guide.md and the source file are the same text", async () => {
    env = await setup({ mcp: await testMcpConfig() });
    const { client } = await authorizedClient(env);
    const tool = (await client.callTool({ name: "get_guide", arguments: {} })) as unknown as { structuredContent: { guide: string } };
    const resource = await client.readResource({ uri: "manyforge://guide/agent" });
    const page = await get("/docs/agent-guide.md");
    expect(tool.structuredContent.guide).toBe(AGENT_GUIDE);
    expect((resource.contents[0] as { text: string }).text).toBe(AGENT_GUIDE);
    expect(page.text).toBe(AGENT_GUIDE);
    expect(sourceFile).toBe(AGENT_GUIDE);
  });

  test("the HTML page renders that text, headings included", async () => {
    env = await setup();
    const { text } = await get("/docs/agent-guide");
    for (const heading of AGENT_GUIDE.split("\n").filter((line) => line.startsWith("## "))) {
      expect(text).toContain(`>${heading.slice(3)}</h2>`);
    }
  });

  test("the guide covers what an agent needs: approval before publish, batching, small output, every error code", () => {
    expect(AGENT_GUIDE).toMatch(/Always preview first/);
    expect(AGENT_GUIDE).toMatch(/customer has seen that exact preview and approved/);
    expect(AGENT_GUIDE).toMatch(/Batch files/);
    expect(AGENT_GUIDE).toMatch(/Prefer small static output/);
    for (const code of [
      "unauthorized", "forbidden", "project_not_found", "artifact_not_found", "preview_not_found", "stale_current", "digest_not_publishable",
      "digest_not_published", "digest_not_retained", "artifact_too_large", "invalid_manifest", "artifact_invalid", "too_many_uploads",
      "static_mode_disabled", "runtime_descriptor_invalid", "dynamic_hosting_disabled", "env_revision_conflict", "invalid_env", "env_limit_exceeded", "env_unavailable", "auth_not_enabled", "auth_provisioning_timeout", "auth_provisioning_failed", "env_name_conflict", "env_name_managed", "app_database_capacity", "app_database_provisioning_failed", "app_database_provisioning_timeout", "app_database_unavailable", "health_check_failed", "env_incomplete", "rollout_in_progress", "runtime_capacity", "runtime_unavailable", "rollout_not_found", "too_many_previews", "invalid_path", "invalid_base64",
      "offset_mismatch", "file_complete", "size_exceeded", "size_mismatch", "size_changed", "digest_mismatch", "digest_changed", "invalid_size",
      "invalid_digest", "file_too_large", "upload_too_large", "too_many_files", "call_too_large", "path_conflict", "server_busy", "empty_upload",
      "incomplete_files", "upload_busy", "upload_finished", "upload_not_found",
    ]) {
      expect([code, AGENT_GUIDE.includes(`\`${code}\``)]).toEqual([code, true]);
    }
  });

  test("every tool the guide and the MCP page name really exists on the remote surface", async () => {
    env = await setup({ mcp: await testMcpConfig() });
    const { client } = await authorizedClient(env);
    const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
    const mcpPage = (await get("/docs/mcp")).text.replaceAll("<code>", "`").replaceAll("</code>", "`");
    for (const text of [AGENT_GUIDE, mcpPage]) {
      for (const [, name] of text.matchAll(/`((?:create|begin|put|finish|abort|get|set|remove|list|revoke|delete|publish|rollback|add|verify)_?[a-z_]*)`/g)) {
        if (/^(?:create_project|begin_upload|put_files|finish_upload|abort_upload|create_preview|get_releases|get_runtime_status|get_rollout|get_logs|restart_preview|get_guide|get_auth_config|set_auth_enabled|set_auth_provider|remove_auth_provider|add_domain|verify_domain|get_domains|get_domain|remove_domain|list_oauth_clients|revoke_oauth_client|revoke_preview_access|delete_preview|publish|rollback)$/.test(name as string)) {
          expect([name, names.has(name as string)]).toEqual([name, true]);
        }
      }
    }
    for (const name of names) expect([name, mcpPage.includes(`\`${name}\``)]).toEqual([name, true]); // the MCP page lists every tool
  });
});

describe("only on the management host", () => {
  test("site and preview hosts never serve the documentation", async () => {
    env = await setup();
    const project = await createProject(env);
    const previewHost = `${"a".repeat(32)}.preview.forge-previews.example`;
    for (const host of [siteHost(project.id), previewHost, "evil.example", "forge-sites.example"]) {
      for (const [path] of PAGES) {
        const res = await get(path, {}, host);
        expect([host, path, res.status]).toEqual([host, path, 404]);
        expect(res.text).not.toContain("ManyForge");
      }
    }
  });

  test("a site's own docs/ directory is the tenant's, served from the site host as an ordinary file", async () => {
    env = await setup();
    const { id, token } = await createProject(env);
    const encoded = encodeArtifactUpload({ "index.html": "<h1>home</h1>", "docs/index.html": "tenant docs", "docs/style.css": "tenant css" });
    expect((await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token))).status).toBe(201);
    const preview = await api(env.server, `/v1/projects/${id}/previews`, token, "POST", { digest: encoded.digest, ttlSeconds: 600 });
    expect(preview.status).toBe(201);
    expect((await api(env.server, `/v1/projects/${id}/publish`, token, "POST", { digest: encoded.digest, expectedCurrentDigest: null })).status).toBe(200);
    const docs = await get("/docs/", {}, siteHost(id));
    expect(docs.text).toBe("tenant docs");
    expect((await get("/docs/style.css", {}, siteHost(id))).text).toBe("tenant css");
    expect((await get("/docs/mcp", {}, siteHost(id))).status).toBe(404);
    expect((await get("/docs/agent-guide.md", {}, siteHost(id))).status).toBe(404);
  });

  test("an ordinary /v1 path next to /docs is untouched", async () => {
    env = await setup();
    expect((await api(env.server, "/v1/projects", undefined, "POST")).status).toBe(401);
    expect((await get("/docs")).status).toBe(200);
  });
});
