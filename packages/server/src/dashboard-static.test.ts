/**
 * The operator dashboard's static files on the management host: routing (redirect, hashed assets, single-page fallback, the session API's
 * own paths), the security headers, the loader's refusals (symlinks, dotfiles, special names, unknown types) and the generated embedding
 * module. Through `server.fetch`, so the host check and the order against the session API are the real ones.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DASHBOARD_CSP, embeddedManifestSource, loadDashboardDirectory, loadEmbeddedDashboard, type DashboardFiles } from "./dashboard-static";
import { MGMT, PREVIEW_BASE, setup, testMcpConfig, type Env } from "./test-support";

const INDEX = '<!doctype html><html><head><script type="module" src="/dashboard/assets/index-abc123.js"></script></head><body><div id="app"></div></body></html>';
const SCRIPT = "export const x = 1;";

const roots: string[] = [];
function build(extra: (root: string) => void = () => undefined): string {
  const root = mkdtempSync(join(tmpdir(), "mf-dashboard-"));
  roots.push(root);
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), INDEX);
  writeFileSync(join(root, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(join(root, "assets", "index-abc123.js"), SCRIPT);
  writeFileSync(join(root, "assets", "index-abc123.css"), "body{margin:0}");
  writeFileSync(join(root, "assets", "font-xyz.woff2"), "wOF2");
  extra(root);
  return root;
}
function files(): DashboardFiles {
  const loaded = loadDashboardDirectory(build());
  if (loaded === undefined) throw new Error("fixture build not loaded");
  return loaded;
}

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function boot(dashboardFiles: DashboardFiles | null, withMcp = true): Promise<Env> {
  env = await setup({ ...(withMcp ? { mcp: await testMcpConfig() } : {}), dashboardFiles });
  return env;
}
async function get(e: Env, path: string, init: RequestInit & { host?: string } = {}): Promise<Response> {
  const { host = MGMT, ...rest } = init;
  return e.server.fetch(new Request(`http://${host}${path}`, rest));
}

const SECURITY = ["content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy"] as const;
function expectSecurity(response: Response): void {
  expect(response.headers.get("content-security-policy")).toBe(DASHBOARD_CSP);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
}

describe("the Content-Security-Policy", () => {
  test("allows only this origin's own files, no inline script or style, no framing", () => {
    const directives = new Map(DASHBOARD_CSP.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)] as const));
    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("style-src")).toEqual(["'self'"]);
    expect(directives.get("connect-src")).toEqual(["'self'"]);
    expect(directives.get("img-src")).toEqual(["'self'", "data:"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'self'"]);
    expect(DASHBOARD_CSP).not.toContain("unsafe-inline");
    expect(DASHBOARD_CSP).not.toContain("unsafe-eval");
  });
});

describe("serving the build", () => {
  test("/dashboard redirects to /dashboard/ (query kept), with the security headers", async () => {
    const e = await boot(files());
    for (const method of ["GET", "HEAD"]) {
      const response = await get(e, "/dashboard?next=1", { method });
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe("/dashboard/?next=1");
      expectSecurity(response);
    }
  });

  test("/dashboard/ is index.html, never cached, with every security header", async () => {
    const e = await boot(files());
    const response = await get(e, "/dashboard/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(INDEX);
    expectSecurity(response);
    for (const name of SECURITY) expect(response.headers.get(name)).not.toBeNull();
  });

  test("a client-side route falls back to index.html, including a deep one", async () => {
    const e = await boot(files());
    for (const path of ["/dashboard/projects", "/dashboard/projects/prj_abc/releases", "/dashboard/login?redirect=%2Fdashboard%2Fprojects", "/dashboard/index.html"]) {
      const response = await get(e, path);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(INDEX);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("hashed assets: right type, one year, immutable, ETag and 304", async () => {
    const e = await boot(files());
    const expectations: Array<[string, string]> = [
      ["/dashboard/assets/index-abc123.js", "text/javascript; charset=utf-8"],
      ["/dashboard/assets/index-abc123.css", "text/css; charset=utf-8"],
      ["/dashboard/assets/font-xyz.woff2", "font/woff2"],
    ];
    for (const [path, type] of expectations) {
      const response = await get(e, path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expectSecurity(response);
      const etag = response.headers.get("etag") ?? "";
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
      const again = await get(e, path, { headers: { "if-none-match": etag } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expectSecurity(again);
    }
    expect(await (await get(e, "/dashboard/assets/index-abc123.js")).text()).toBe(SCRIPT);
  });

  test("HEAD answers the headers without a body", async () => {
    const e = await boot(files());
    const response = await get(e, "/dashboard/assets/index-abc123.js", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(SCRIPT.length));
    expect(await response.text()).toBe("");
  });

  test("a root file such as the favicon is served revalidated, not immutable", async () => {
    const e = await boot(files());
    const response = await get(e, "/dashboard/favicon.svg");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("cache-control")).toBe("public, no-cache");
  });

  test("a missing asset or a path that looks like a file is 404 with the headers, never index.html", async () => {
    const e = await boot(files());
    for (const path of ["/dashboard/assets/missing-1.js", "/dashboard/assets/", "/dashboard/assets", "/dashboard/assets/a/b.js", "/dashboard/missing.js"]) {
      const response = await get(e, path);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("<!doctype");
      expectSecurity(response);
    }
  });

  test("a deep app route with a dot in a segment still gets the app on reload", async () => {
    const e = await boot(files());
    for (const path of ["/dashboard/projetos/prj_x/dominios/www.cliente.com.br", "/dashboard/x/y.map"]) {
      const response = await get(e, path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toContain("<!doctype");
      expectSecurity(response);
    }
  });

  test("only GET and HEAD: everything else is 405 with Allow", async () => {
    const e = await boot(files());
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      for (const path of ["/dashboard", "/dashboard/", "/dashboard/assets/index-abc123.js", "/dashboard/projects"]) {
        const response = await get(e, path, { method, ...(method === "DELETE" ? {} : { body: "x" }) });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("GET, HEAD");
        expectSecurity(response);
      }
    }
  });
});

describe("what is never served", () => {
  test("traversal, dotfiles, encoded separators and NUL are 404, whatever the escaping", async () => {
    const e = await boot(files());
    const paths = [
      "/dashboard/../etc/passwd",
      "/dashboard/%2e%2e/%2e%2e/etc/passwd",
      "/dashboard/assets/..%2f..%2findex.html",
      "/dashboard/assets/%2e%2e/index.html",
      "/dashboard/assets/..%5cindex.html",
      "/dashboard/.env",
      "/dashboard/assets/.hidden",
      "/dashboard/%2eenv",
      "/dashboard/assets/index-abc123.js%00.png",
      "/dashboard/%ZZ",
    ];
    for (const path of paths) {
      const response = await get(e, path);
      const body = await response.text();
      expect(body).not.toContain("root:");
      expect(body).not.toContain(SCRIPT);
      expect([200, 404]).toContain(response.status); // a normalized "/etc/passwd" never reaches the dashboard handler at all
      if (response.status === 200) expect(body).toBe(INDEX); // only possible for a path the URL parser reduced to a SPA route
    }
    expect((await get(e, "/dashboard/.env")).status).toBe(404);
    expect((await get(e, "/dashboard/assets/.hidden")).status).toBe(404);
    expect((await get(e, "/dashboard/%ZZ")).status).toBe(404);
  });

  test("/dashboard/api and below are the session API's, not the single-page app's", async () => {
    const e = await boot(files());
    for (const path of ["/dashboard/api", "/dashboard/api/", "/dashboard/api/unknown", "/dashboard/api/session/x"]) {
      const response = await get(e, path);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type") ?? "").toContain("application/json");
      expect(await response.text()).not.toContain("<!doctype");
    }
    // The session API is still reachable behind the static handler: an unauthenticated read is its own answer, not index.html.
    const session = await get(e, "/dashboard/api/session");
    expect(session.headers.get("content-type") ?? "").toContain("application/json");
    expect(await session.text()).not.toContain("<!doctype");
  });

  test("other hosts never get the dashboard", async () => {
    const e = await boot(files());
    for (const host of [`other.${PREVIEW_BASE}`, "example.com", `x.${MGMT}`]) {
      const response = await get(e, "/dashboard/", { host });
      expect(response.status).not.toBe(200);
      expect(await response.text()).not.toContain("<!doctype");
    }
  });

  test("without the operator password there is no dashboard at all", async () => {
    const e = await boot(files(), false);
    const response = await get(e, "/dashboard/");
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("<!doctype");
  });
});

describe("without a build", () => {
  test("every dashboard page answers 503 with the headers, the redirect still works, and the REST API is unaffected", async () => {
    const e = await boot(null);
    for (const path of ["/dashboard/", "/dashboard/projects", "/dashboard/assets/index-abc.js"]) {
      const response = await get(e, path);
      expect(response.status).toBe(503);
      expect(response.headers.get("content-type") ?? "").toContain("application/json");
      expect(await response.text()).toContain("dashboard_unavailable");
      expectSecurity(response);
    }
    expect((await get(e, "/dashboard")).status).toBe(308);
    // The session API is not the static handler's: an unknown path there is the API's 404, not the dashboard's 503.
    expect((await get(e, "/dashboard/api/unknown")).status).toBe(404);
    expect((await get(e, "/v1/projects")).status).toBe(401);
  });
});

describe("the loader", () => {
  test("loads a build, and returns undefined for no directory or no index.html", () => {
    const loaded = loadDashboardDirectory(build());
    expect([...(loaded?.keys() ?? [])].sort()).toEqual(["assets/font-xyz.woff2", "assets/index-abc123.css", "assets/index-abc123.js", "favicon.svg", "index.html"]);
    expect(loadDashboardDirectory(join(tmpdir(), "mf-dashboard-does-not-exist"))).toBeUndefined();
    const empty = mkdtempSync(join(tmpdir(), "mf-dashboard-"));
    roots.push(empty);
    expect(loadDashboardDirectory(empty)).toBeUndefined();
  });

  test("ignores dotfiles but refuses a symlink, a nested directory, an unexpected directory and an unknown type", () => {
    const withDot = build((root) => writeFileSync(join(root, ".DS_Store"), "x"));
    expect(loadDashboardDirectory(withDot)?.has(".DS_Store")).toBe(false);

    const outside = mkdtempSync(join(tmpdir(), "mf-dashboard-outside-"));
    roots.push(outside);
    writeFileSync(join(outside, "secret.js"), "secret");
    const linked = build((root) => symlinkSync(join(outside, "secret.js"), join(root, "assets", "evil.js")));
    expect(() => loadDashboardDirectory(linked)).toThrow(/unexpected entry/);
    const linkedRoot = build((root) => symlinkSync(join(outside, "secret.js"), join(root, "evil.js")));
    expect(() => loadDashboardDirectory(linkedRoot)).toThrow(/symbolic link/);

    expect(() => loadDashboardDirectory(build((root) => mkdirSync(join(root, "assets", "deep"))))).toThrow(/unexpected entry/);
    expect(() => loadDashboardDirectory(build((root) => mkdirSync(join(root, "other"))))).toThrow(/unexpected entry/);
    expect(() => loadDashboardDirectory(build((root) => writeFileSync(join(root, "assets", "tool.exe"), "x")))).toThrow(/unexpected file type/);
    expect(() => loadDashboardDirectory(build((root) => writeFileSync(join(root, "bad name.js"), "x")))).toThrow(/unexpected path/);
  });

  test("an embedded manifest is checked the same way", () => {
    const dir = build();
    const ok = loadEmbeddedDashboard({ "index.html": join(dir, "index.html"), "assets/index-abc123.js": join(dir, "assets", "index-abc123.js") });
    expect(ok.has("index.html")).toBe(true);
    expect(() => loadEmbeddedDashboard({ "assets/index-abc123.js": join(dir, "assets", "index-abc123.js") })).toThrow(/no index\.html/);
    expect(() => loadEmbeddedDashboard({ "index.html": join(dir, "index.html"), "../escape.js": join(dir, "index.html") })).toThrow(/unexpected path/);
    expect(() => loadEmbeddedDashboard({ "index.html": join(dir, "index.html"), "x/y.js": join(dir, "index.html") })).toThrow(/unexpected path/);
  });
});

describe("the embedding module", () => {
  test("is one file import per build file and a manifest, built only from checked names", () => {
    const source = embeddedManifestSource(["index.html", "assets/index-abc123.js"], "../../dashboard/dist");
    expect(source).toContain('import file0 from "../../dashboard/dist/assets/index-abc123.js" with { type: "file" };');
    expect(source).toContain('import file1 from "../../dashboard/dist/index.html" with { type: "file" };');
    expect(source).toContain('  "assets/index-abc123.js": file0,');
    expect(source).toContain('  "index.html": file1,');
    expect(() => embeddedManifestSource(["index.html", 'assets/x"; process.exit(1); //.js'], ".")).toThrow(/unexpected path/);
    expect(() => embeddedManifestSource(["assets/a.js"], ".")).toThrow(/no index\.html/);
  });
});
