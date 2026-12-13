/**
 * The public documentation of this ManyForge server, served on the management host:
 *
 *   /docs, /docs/mcp, /docs/api, /docs/agent-guide     HTML
 *   /docs/agent-guide.md                               the agent guide as Markdown (what `get_guide` returns)
 *   /docs/style.css                                    the one stylesheet
 *
 * They are public and need no configuration beyond the management host: no password, no OAuth. The
 * Markdown is curated source embedded in the binary (`with { type: "text" }`), rendered once, at
 * startup, into a fixed layout. Nothing here reads a request value except the path, the method and
 * `If-None-Match`; the host that appears in the text is the configured management host, never a
 * header. Raw HTML in the Markdown is never emitted (`noHtmlBlocks`, `noHtmlSpans`, `tagFilter`), and a
 * rendered page with a link scheme other than https, a relative path or an anchor is refused at startup.
 */
import { createHash } from "node:crypto";
import { AGENT_GUIDE } from "@manyforge/mcp-tools";
import apiSource from "./docs/api.md" with { type: "text" };
import indexSource from "./docs/index.md" with { type: "text" };
import mcpSource from "./docs/mcp.md" with { type: "text" };

export const DOCS_PATH = "/docs";

/** No script, no inline style, no remote resource, no framing, no form. The one stylesheet is same-origin. */
export const DOCS_CSP = "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS = {
  "Content-Security-Policy": DOCS_CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  // Public, but revalidated on every use: the ETag makes that a cheap 304.
  "Cache-Control": "public, no-cache",
} as const;

export const STYLE_SHEET = `:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#16181d;--muted:#5a6070;--card:#fff;--line:#d9dce3;--accent:#1d4ed8;--code:#eef0f4}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--fg:#e8eaee;--muted:#9aa1b1;--card:#1c1f25;--line:#2e333c;--accent:#7aa2ff;--code:#252932}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
header{background:var(--card);border-bottom:1px solid var(--line)}
nav{max-width:60rem;margin:0 auto;padding:.75rem 1.25rem;display:flex;flex-wrap:wrap;gap:.25rem 1.25rem;align-items:center}
nav .brand{font-weight:700;margin-right:auto;color:var(--fg);text-decoration:none}
nav a{color:var(--muted);text-decoration:none}
nav a[aria-current=page]{color:var(--fg);font-weight:600}
main{max-width:60rem;margin:1.5rem auto 4rem;padding:0 1.25rem}
article{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1.5rem 1.75rem;overflow-wrap:anywhere}
h1{font-size:1.9rem;margin-top:0}
h2{font-size:1.4rem;margin-top:2.2rem;padding-top:.5rem;border-top:1px solid var(--line)}
h3{font-size:1.15rem;margin-top:1.6rem}
a{color:var(--accent)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;background:var(--code);padding:.1em .35em;border-radius:.25rem}
pre{background:var(--code);padding:.9rem 1rem;border-radius:.5rem;overflow-x:auto}
pre code{background:none;padding:0}
table{border-collapse:collapse;display:block;overflow-x:auto;max-width:100%}
th,td{border:1px solid var(--line);padding:.4rem .65rem;text-align:left;vertical-align:top}
th{background:var(--code)}
`;

const PAGE_DEFS = [
  { path: "/docs", slug: "index", title: "ManyForge", nav: "Início" },
  { path: "/docs/mcp", slug: "mcp", title: "MCP: conectar e usar", nav: "MCP" },
  { path: "/docs/api", slug: "api", title: "API REST", nav: "API" },
  { path: "/docs/agent-guide", slug: "agent-guide", title: "Guia do agente", nav: "Guia do agente" },
] as const;

type Source = { readonly markdown: string };

/** Markdown to HTML: headings get ids, raw HTML is escaped (not rendered), GFM-dangerous tags are filtered. */
export function renderDocsMarkdown(markdown: string): string {
  const html = Bun.markdown.html(markdown, { headings: { ids: true }, noHtmlBlocks: true, noHtmlSpans: true, tagFilter: true });
  assertSafeLinks(html);
  return html;
}

/** Only https links, site-relative paths and in-page anchors may appear; anything else fails startup. */
export function assertSafeLinks(html: string): void {
  for (const match of html.matchAll(/\b(?:href|src)="([^"]*)"/gi)) {
    const value = match[1] as string;
    if (!/^(?:\/(?!\/)|#|https:\/\/)/.test(value)) throw new Error(`unsafe link in the documentation: ${value.slice(0, 40)}`);
  }
  if (/<\s*(?:script|iframe|object|embed|style|link|meta|base|form)\b/i.test(html)) throw new Error("raw HTML in the documentation");
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"));

/** Substitutes the deployment's own addresses. Values are configuration (a validated DNS name), never request data. */
function fill(markdown: string, managementHost: string): string {
  return markdown
    .replaceAll("{{MCP_URL}}", `https://${managementHost}/mcp`)
    .replaceAll("{{BASE_URL}}", `https://${managementHost}`)
    .replaceAll("{{DOCS}}", DOCS_PATH)
    .replaceAll("{{HOST}}", managementHost);
}

function layout(page: (typeof PAGE_DEFS)[number], body: string): string {
  const nav = PAGE_DEFS.map(
    (entry) => `<a href="${entry.path}"${entry.path === page.path ? ' aria-current="page"' : ""}>${escapeHtml(entry.nav)}</a>`,
  ).join("\n");
  const alternate = page.slug === "agent-guide" ? `<link rel="alternate" type="text/markdown" href="/docs/agent-guide.md">\n` : "";
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(page.title)} - ManyForge</title>
<link rel="stylesheet" href="/docs/style.css">
${alternate}</head>
<body>
<header>
<nav>
<a class="brand" href="/docs">ManyForge</a>
${nav}
<a href="/docs/agent-guide.md">agent-guide.md</a>
</nav>
</header>
<main>
<article>
${body}</article>
</main>
</body>
</html>
`;
}

type Asset = { readonly body: string; readonly bytes: number; readonly type: string; readonly etag: string };

function asset(body: string, type: string): Asset {
  const bytes = new TextEncoder().encode(body).byteLength;
  return { body, bytes, type, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}

const rendered = new Map<string, ReadonlyMap<string, Asset>>();

/** Renders every page for a management host, once; later servers with the same host share the result. */
function renderAll(managementHost: string): ReadonlyMap<string, Asset> {
  const cached = rendered.get(managementHost);
  if (cached !== undefined) return cached;
  const sources: Record<string, Source> = {
    index: { markdown: indexSource },
    mcp: { markdown: mcpSource },
    api: { markdown: apiSource },
    "agent-guide": { markdown: AGENT_GUIDE },
  };
  const pages = new Map<string, Asset>();
  for (const page of PAGE_DEFS) {
    const source = sources[page.slug] as Source;
    pages.set(page.path, asset(layout(page, renderDocsMarkdown(fill(source.markdown, managementHost))), "text/html; charset=utf-8"));
  }
  pages.set("/docs/agent-guide.md", asset(AGENT_GUIDE, "text/markdown; charset=utf-8"));
  pages.set("/docs/style.css", asset(STYLE_SHEET, "text/css; charset=utf-8"));
  rendered.set(managementHost, pages);
  return pages;
}

/** `If-None-Match` matches a strong ETag, with or without `W/`, in a list, or as `*`. */
function matches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header.split(",").some((part) => {
    const candidate = part.trim().replace(/^W\//, "");
    return candidate === "*" || candidate === etag;
  });
}

export type DocsSite = {
  /** `undefined` when the path is not one of the documentation's (the caller routes it elsewhere). */
  readonly handle: (request: Request) => Response | undefined;
};

export function createDocsSite(options: { readonly managementHost: string }): DocsSite {
  const pages = renderAll(options.managementHost);
  return {
    handle: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/docs/") {
        return new Response(null, { status: 308, headers: { Location: DOCS_PATH, ...SECURITY_HEADERS } });
      }
      const page = pages.get(path);
      if (page === undefined) return undefined;
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD", ...SECURITY_HEADERS } });
      }
      const headers = { ...SECURITY_HEADERS, ETag: page.etag, "Content-Type": page.type };
      if (matches(request.headers.get("if-none-match"), page.etag)) return new Response(null, { status: 304, headers });
      return new Response(request.method === "HEAD" ? null : page.body, {
        status: 200,
        headers: { ...headers, "Content-Length": String(page.bytes) },
      });
    },
  };
}
