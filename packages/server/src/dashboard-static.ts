/**
 * The operator dashboard's static files (the Vue + Vite build of `packages/dashboard`), served on the management host:
 *
 *   GET|HEAD /dashboard                  308 to /dashboard/
 *   GET|HEAD /dashboard/assets/<name>    a hashed build file, cached for a year (`immutable`); an unknown name is 404, never index.html
 *   GET|HEAD /dashboard/<root file>      favicon and the like, revalidated on every use
 *   GET|HEAD /dashboard/<anything else>  index.html, `no-store`: the single-page app's own routes (a path ending in a file extension is 404)
 *   /dashboard/api and /dashboard/api/*  not ours: the session API (`dashboard-session.ts`); any other path there is the API's 404
 *
 * Trust model:
 * - The files are read ONCE, at startup, into memory (from the files embedded in the compiled executable, or from the build directory of
 *   a source run) and requests are answered from a map keyed by build-relative name. No request value ever reaches the filesystem, so a
 *   traversal, a dotfile, a symlink or a TOCTOU swap cannot serve anything that was not loaded. The loader itself refuses symlinks,
 *   special files, dotfiles and unexpected file types, and bounds the number and size of files.
 * - Only GET and HEAD are answered (405 otherwise). Every response, errors and redirects included, carries the security headers below.
 * - The page is the operator's control surface, so a script injected into this origin would hold the operator's session (docs/threat-model.md).
 *   The CSP lets nothing run or load but this origin's own files: no inline script, no inline style element or attribute, no eval, no
 *   remote resource, no framing, no `<base>`, and forms only to this origin. (The build needs nothing more: Vue and the component library
 *   change styles through the CSSOM, which a style-src without 'unsafe-inline' allows.)
 * - Without the build (a source run that never ran the dashboard build) the dashboard answers 503, the server runs, and the REST and
 *   MCP interfaces are unaffected.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, errorResponse } from "./errors";

export const DASHBOARD_PATH = "/dashboard";

/** Exactly this origin's own files; nothing inline, nothing remote, no framing. */
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS = {
  "Content-Security-Policy": DASHBOARD_CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
} as const;

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const MAX_FILES = 2000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** One build-relative path segment: no dot first, nothing that is not a plain file-name character. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._@+=~-]{0,199}$/;

export type DashboardFile = { readonly body: Uint8Array; readonly type: string; readonly etag: string };
/** Build-relative name (`index.html`, `assets/index-abc.js`) to file. Always contains `index.html`. */
export type DashboardFiles = ReadonlyMap<string, DashboardFile>;

function makeFile(name: string, body: Uint8Array): DashboardFile {
  const type = MIME[extname(name).toLowerCase()] as string; // assertBuildName has checked it
  return { body, type, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}

/** Throws for a build-relative name the loader will not take: not one or two plain segments, or a file type it does not serve. */
function assertBuildName(name: string): void {
  const segments = name.split("/");
  if (segments.length < 1 || segments.length > 2 || !segments.every((s) => SEGMENT.test(s))) throw new Error(`unexpected path in the dashboard build: ${name.slice(0, 80)}`);
  if (segments.length === 2 && segments[0] !== "assets") throw new Error(`unexpected path in the dashboard build: ${name.slice(0, 80)}`);
  if (MIME[extname(name).toLowerCase()] === undefined) throw new Error(`unexpected file type in the dashboard build: ${name.slice(0, 80)}`);
}

/** Refuses a file over the per-file cap from its size, before reading it. */
function readBounded(path: string): Uint8Array {
  if (statSync(path).size > MAX_FILE_BYTES) throw new Error("the dashboard build is too large");
  return new Uint8Array(readFileSync(path));
}

/** Throws (a startup problem, never a request-time one) for a name or size the loader will not take. */
function checkedFiles(entries: Iterable<readonly [string, () => Uint8Array]>): DashboardFiles {
  const files = new Map<string, DashboardFile>();
  let total = 0;
  for (const [name, read] of entries) {
    assertBuildName(name);
    if (files.size >= MAX_FILES) throw new Error("the dashboard build has too many files");
    const body = read();
    total += body.byteLength;
    if (body.byteLength > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new Error("the dashboard build is too large");
    files.set(name, makeFile(name, body));
  }
  if (!files.has("index.html")) throw new Error("the dashboard build has no index.html");
  return files;
}

/**
 * Reads a Vite `dist` directory: regular files only (no symlink, no special file), no dotfiles, at most one directory level
 * (`assets/`). `undefined` when the directory or its `index.html` does not exist; anything else unexpected throws.
 */
export function loadDashboardDirectory(directory: string): DashboardFiles | undefined {
  let top: string[];
  try {
    if (!lstatSync(directory).isDirectory()) return undefined;
    top = readdirSync(directory);
  } catch {
    return undefined;
  }
  const names: string[] = [];
  for (const entry of top.sort()) {
    if (entry.startsWith(".")) continue;
    const info = lstatSync(join(directory, entry));
    if (info.isSymbolicLink()) throw new Error(`the dashboard build contains a symbolic link: ${entry}`);
    if (info.isFile()) names.push(entry);
    else if (info.isDirectory() && entry === "assets") {
      for (const inner of readdirSync(join(directory, entry)).sort()) {
        if (inner.startsWith(".")) continue;
        const innerInfo = lstatSync(join(directory, entry, inner));
        if (innerInfo.isSymbolicLink() || !innerInfo.isFile()) throw new Error(`unexpected entry in the dashboard build: assets/${inner}`);
        names.push(`assets/${inner}`);
      }
    } else throw new Error(`unexpected entry in the dashboard build: ${entry}`);
  }
  if (!names.includes("index.html")) return undefined;
  return checkedFiles(names.map((name) => [name, () => readBounded(join(directory, name))] as const));
}

/** Files embedded in the compiled executable: build-relative name to the path Bun gives an embedded file. */
export function loadEmbeddedDashboard(embedded: Readonly<Record<string, string>>): DashboardFiles {
  return checkedFiles(Object.entries(embedded).map(([name, path]) => [name, () => readBounded(path)] as const));
}

let registered: Readonly<Record<string, string>> | undefined;
/** Called by the executable's entry point with the generated manifest of the files it embeds (see `embed-dashboard-main.ts`). */
export function registerEmbeddedDashboard(embedded: Readonly<Record<string, string>>): void {
  registered = embedded;
}

let loaded: { readonly files: DashboardFiles | undefined } | undefined;
/**
 * The dashboard files of this process: the embedded ones when the executable carries them, otherwise `packages/dashboard/dist` next to
 * this source tree (a source run), otherwise `undefined`. Loaded once.
 */
export function loadDashboardFiles(): DashboardFiles | undefined {
  if (loaded === undefined) {
    let files: DashboardFiles | undefined;
    try {
      files =
        registered !== undefined
          ? loadEmbeddedDashboard(registered)
          : loadDashboardDirectory(fileURLToPath(new URL("../../dashboard/dist", import.meta.url)));
    } catch (error) {
      // A broken build is a deployment problem, not a reason to stop serving the API: the dashboard answers 503 and says why here.
      console.error(`manyforge: the dashboard build is unusable and the dashboard is off: ${error instanceof Error ? error.message : "unknown error"}`);
      files = undefined;
    }
    loaded = { files };
  }
  return loaded.files;
}

function withSecurity(response: Response, extra: Record<string, string> = {}): Response {
  for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...extra })) response.headers.set(name, value);
  return response;
}

const failure = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  withSecurity(errorResponse(new ApiError(status, code, message)), headers);

function matches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header.split(",").some((part) => {
    const candidate = part.trim().replace(/^W\//, "");
    return candidate === "*" || candidate === etag;
  });
}

export type DashboardStatic = {
  /** `undefined` when the path is not the dashboard's (the caller routes it elsewhere), including everything under `/dashboard/api`. */
  readonly handle: (request: Request) => Response | undefined;
};

/** `files` is `undefined` when no build is available: every dashboard page then answers 503. */
export function createDashboardStatic(options: { readonly files: DashboardFiles | undefined }): DashboardStatic {
  const { files } = options;
  const index = files?.get("index.html");

  function serve(request: Request, file: DashboardFile, cacheControl: string): Response {
    const headers = { "Content-Type": file.type, "Cache-Control": cacheControl, ETag: file.etag };
    if (matches(request.headers.get("if-none-match"), file.etag)) return withSecurity(new Response(null, { status: 304, headers }));
    return withSecurity(new Response(request.method === "HEAD" ? null : (file.body as Uint8Array<ArrayBuffer>), { status: 200, headers: { ...headers, "Content-Length": String(file.body.byteLength) } }));
  }

  return {
    handle: (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path !== DASHBOARD_PATH && !path.startsWith(`${DASHBOARD_PATH}/`)) return undefined;
      if (path === `${DASHBOARD_PATH}/api` || path.startsWith(`${DASHBOARD_PATH}/api/`)) return undefined;
      if (request.method !== "GET" && request.method !== "HEAD") {
        return failure(405, "method_not_allowed", "only GET and HEAD are allowed here", { Allow: "GET, HEAD" });
      }
      if (path === DASHBOARD_PATH) {
        return withSecurity(new Response(null, { status: 308, headers: { Location: `${DASHBOARD_PATH}/${url.search}`, "Cache-Control": "no-store" } }));
      }
      if (files === undefined || index === undefined) {
        return failure(503, "dashboard_unavailable", "this server was started without the dashboard build");
      }
      const notFound = () => failure(404, "not_found", "no such file");
      let segments: string[];
      try {
        segments = path.slice(DASHBOARD_PATH.length + 1).split("/").map((segment) => decodeURIComponent(segment));
      } catch {
        return notFound();
      }
      // After decoding: a dot-segment, a dotfile, a separator or a NUL hidden in an escape is never a lookup key.
      if (segments.some((s) => s.startsWith(".") || s.includes("/") || s.includes("\\") || s.includes("\0"))) return notFound();
      const [first] = segments;
      if (first === "assets") {
        const file = segments.length === 2 ? files.get(`assets/${segments[1]}`) : undefined;
        // A missing hashed file is a 404, not the app: answering it with index.html would break module loading with a MIME error and
        // cache the wrong thing for a year.
        return file === undefined ? notFound() : serve(request, file, "public, max-age=31536000, immutable");
      }
      if (segments.length === 1 && first !== undefined && first !== "" && first !== "index.html") {
        const file = files.get(first);
        if (file !== undefined) return serve(request, file, "public, no-cache");
      }
      // Vite emits files only at the top level and under assets/: a missing top-level name that looks like a file is a 404. Deeper
      // paths are app routes even when a segment has a dot (a hostname, a version), so a reload there still gets the app.
      if (segments.length === 1 && /\.[A-Za-z0-9]{1,8}$/.test(first ?? "") && first !== "index.html") return notFound();
      return serve(request, index, "no-store");
    },
  };
}

/**
 * The TypeScript source of a module that embeds a dashboard build into a compiled executable: one `with { type: "file" }` import per
 * file (Bun then carries each file inside the executable and gives its import the path to read it from) and the manifest
 * `DASHBOARD_EMBEDDED`, build-relative name to that path. `names` are the build-relative names, `importPrefix` is the relative path from
 * the generated module to the build directory. Every name is checked like the loader checks it, and every string is emitted with
 * `JSON.stringify`, so the generated source cannot be steered by a file name.
 */
export function embeddedManifestSource(names: readonly string[], importPrefix: string): string {
  const sorted = [...names].sort();
  for (const name of sorted) assertBuildName(name);
  if (!sorted.includes("index.html")) throw new Error("the dashboard build has no index.html");
  const lines = [
    "// Generated by embed-dashboard-main.ts. Do not edit; do not commit.",
    ...sorted.map((name, i) => `import file${i} from ${JSON.stringify(`${importPrefix}/${name}`)} with { type: "file" };`),
    "export const DASHBOARD_EMBEDDED: Readonly<Record<string, string>> = {",
    ...sorted.map((name, i) => `  ${JSON.stringify(name)}: file${i},`),
    "};",
    "",
  ];
  return lines.join("\n");
}
