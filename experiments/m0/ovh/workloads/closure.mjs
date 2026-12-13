// Copies the production dependency closure of a package list from a source node_modules into a target one.
import { readFileSync, existsSync, mkdirSync, cpSync } from "node:fs";
import { join } from "node:path";
const [,, src, dst, ...roots] = process.argv;
const seen = new Set();
const skip = new Set(["sharp"]);
function resolveDir(name, fromDir) {
  let d = fromDir;
  for (;;) { const p = join(d, "node_modules", name); if (existsSync(join(p, "package.json"))) return p; const up = join(d, ".."); if (up === d) break; d = up; }
  const p = join(src, name); return existsSync(join(p, "package.json")) ? p : null;
}
function walk(name, fromDir) {
  if (skip.has(name) || seen.has(name)) return;
  const dir = resolveDir(name, fromDir);
  if (!dir) { console.error("unresolved:", name); return; }
  seen.add(name);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  mkdirSync(join(dst, name), { recursive: true });
  cpSync(dir, join(dst, name), { recursive: true, dereference: true });
  for (const dep of Object.keys(pkg.dependencies ?? {})) walk(dep, dir);
}
for (const r of roots) walk(r, join(src, ".."));
console.log([...seen].length, "packages:", [...seen].join(" "));
