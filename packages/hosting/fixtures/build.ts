/**
 * Builds the artifact directories the hosting KVM suite uploads (test code, not part of ManyForge):
 *
 *   out/elysia-v1, out/elysia-v2, out/elysia-bad   one Bun bundle each (the marker differs)
 *   out/astro-bundled                              Astro SSR, vite.ssr.noExternal: true (dependencies baked in)
 *   out/astro-closure                              Astro SSR, dependencies external + pruned production node_modules
 *
 * Every directory is a complete artifact: the server entry, client files and `.manyforge/runtime.json`.
 * Run: `bun packages/hosting/fixtures/build.ts` (needs `bun install` in fixtures/elysia and fixtures/astro first).
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "out");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const run = (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
  const result = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed:\n${result.stdout.toString()}\n${result.stderr.toString()}`);
  return result.stdout.toString();
};

const descriptor = (entry: string, kind: "elysia" | "astro-ssr", timeoutSeconds = 30) =>
  JSON.stringify({
    schema: 1,
    kind,
    runtime: "bun-1.4.5",
    entry,
    health: { path: "/healthz", timeoutSeconds },
    env: { required: [], optional: ["FIXTURE_GREETING", "FIXTURE_SECRET"] },
  });

function writeDescriptor(dir: string, entry: string, kind: "elysia" | "astro-ssr", timeoutSeconds = 30) {
  mkdirSync(join(dir, ".manyforge"), { recursive: true });
  writeFileSync(join(dir, ".manyforge", "runtime.json"), descriptor(entry, kind, timeoutSeconds));
}

// Elysia: the marker is baked into the source, then one bundle is built per marker.
for (const marker of ["v1", "v2", "bad3"]) {
  const dir = join(out, marker === "bad3" ? "elysia-bad" : `elysia-${marker}`);
  const source = join(here, "elysia", "src", `server.${marker}.ts`);
  writeFileSync(source, readFileSync(join(here, "elysia", "src", "server.ts"), "utf8").replaceAll("__MARKER__", marker));
  mkdirSync(join(dir, "server"), { recursive: true });
  run(["bun", "build", source, "--target=bun", "--outfile", join(dir, "server", "entry.mjs")], join(here, "elysia"));
  rmSync(source);
  writeDescriptor(dir, "server/entry.mjs", "elysia", marker === "bad3" ? 8 : 30); // the bad one fails its gate quickly
}

// Astro SSR on Bun, two recipes.
for (const recipe of ["bundled", "closure"] as const) {
  const dir = join(out, `astro-${recipe}`);
  run(["bun", "run", "build"], join(here, "astro"), { RECIPE: recipe, PUBLIC_MARKER: `astro-${recipe}` });
  cpSync(join(here, "astro", "dist"), dir, { recursive: true });
  if (recipe === "closure") {
    const log = run(["node", join(here, "closure.mjs"), join(here, "astro", "node_modules"), join(dir, "node_modules"), "astro", "@astrojs/node"], here);
    console.log(`astro-closure: ${log.trim().split("\n").pop()?.slice(0, 120)}`);
  }
  writeDescriptor(dir, "server/entry.mjs", "astro-ssr");
}
console.log("built", out);
