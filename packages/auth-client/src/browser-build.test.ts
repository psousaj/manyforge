import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ENTRY = join(import.meta.dir, "index.ts");

/** The packages the browser bundle may contain: Better Auth's client and what it is built on. */
const ALLOWED_PACKAGES = ["better-auth", "@better-auth/core", "@better-fetch/fetch", "better-call", "defu", "nanostores"];
/** Server-only code that must never be reachable from the client entry. */
const FORBIDDEN_INPUT = [
  /\/node_modules\/pg(\/|$)/,
  /\/node_modules\/pg-/,
  /\/node_modules\/kysely/,
  /@better-auth\/kysely-adapter/,
  /@better-auth\/(drizzle|prisma|mongo|memory)-adapter/,
  /\/better-auth\/dist\/(api|db|adapters|auth|crypto|oauth2|cookies|integrations|plugins|social-providers)\//,
  /\/@manyforge\//,
  /\/packages\/(auth-service|server|storage|gateway|sandbox|artifacts)\//,
];

function packageOf(path: string): string | undefined {
  const match = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path.replaceAll("\\", "/"));
  return match?.[1]?.replace(/@\d.*$/, "");
}

type Built = { code: string; inputs: string[] };

async function build(entry: string, files?: Record<string, string>): Promise<Built> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    metafile: true,
    ...(files !== undefined ? { files } : {}),
  });
  expect(result.success).toBe(true);
  expect(result.outputs).toHaveLength(1);
  const code = await result.outputs[0]?.text();
  expect(code).toBeString();
  const inputs = Object.keys((result as unknown as { metafile: { inputs: Record<string, unknown> } }).metafile.inputs);
  return { code: code as string, inputs };
}

/** Returns what is wrong with a bundle: server inputs, packages outside the allowlist, Node/DB imports in the output. */
function violations({ code, inputs }: Built): string[] {
  const found: string[] = [];
  if (/(?:from|import|require)\s*\(?\s*["']node:/.test(code)) found.push("imports a node: module");
  if (/(?:from|import|require)\s*\(?\s*["'](?:fs|path|os|net|tls|crypto|stream|child_process|http|https|zlib|dns|buffer)["']/.test(code)) {
    found.push("imports a Node built-in");
  }
  if (/(?:from|import|require)\s*\(?\s*["'](?:pg|kysely|better-call|@better-auth\/kysely-adapter)["']/.test(code)) found.push("imports a database/server package");
  if (/kysely|PostgresDialect|pg-pool|getMigrations|createAuthEndpoint|toAuthEndpoints/i.test(code)) found.push("contains database or server code");
  for (const input of inputs) {
    const normalized = `/${input.replaceAll("\\", "/")}`;
    if (FORBIDDEN_INPUT.some((pattern) => pattern.test(normalized))) found.push(`forbidden input ${input}`);
    const pkg = packageOf(normalized);
    if (pkg !== undefined && !ALLOWED_PACKAGES.includes(pkg)) found.push(`package outside the allowlist: ${pkg}`);
  }
  // Only the client half of better-call (its error class) may be present, never its router.
  const betterCall = inputs.filter((input) => /better-call\//.test(input));
  if (betterCall.some((input) => !/better-call\/dist\/error\.mjs$/.test(input))) found.push("better-call beyond its error module");
  return found;
}

describe("browser bundle", () => {
  test("`bun build --target=browser` of the entry contains no server modules and no Node imports", async () => {
    const built = await build(ENTRY);
    expect(built.inputs.length).toBeGreaterThan(5);
    expect(violations(built)).toEqual([]);
    // The client is small; pulling the server in would multiply this.
    expect(built.code.length).toBeLessThan(150_000);
  });

  test("the check itself catches server code (negative control)", async () => {
    // Better Auth's server entry, bundled for the browser, must be flagged.
    const entry = join(import.meta.dir, "__control__.ts");
    const built = await build(entry, { [entry]: 'import { betterAuth } from "better-auth"; console.log(betterAuth);' });
    expect(violations(built).length).toBeGreaterThan(0);
  });
});
