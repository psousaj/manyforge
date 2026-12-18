/**
 * `bun packages/server/src/embed-dashboard-main.ts <dashboard dist directory> <output module>`: writes the TypeScript module that makes a
 * compiled executable carry the dashboard build (the Dockerfile runs it between the dashboard build and `bun build --compile`; see
 * `embeddedManifestSource`). It reads the directory with the same rules the server's loader applies (regular files only, no symlink, no
 * dotfile, known file types, bounded size), so a build the server would refuse is refused here, at build time, not at startup.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { embeddedManifestSource, loadDashboardDirectory } from "./dashboard-static";

const [distArgument, outArgument] = Bun.argv.slice(2);
if (distArgument === undefined || outArgument === undefined) {
  console.error("usage: embed-dashboard-main.ts <dashboard dist directory> <output module>");
  process.exit(2);
}
const dist = resolve(distArgument);
const out = resolve(outArgument);
const files = loadDashboardDirectory(dist);
if (files === undefined) {
  console.error(`no dashboard build in ${dist} (run \`bun run --cwd packages/dashboard build\` first)`);
  process.exit(2);
}
let prefix = relative(dirname(out), dist).split("\\").join("/");
if (isAbsolute(prefix)) prefix = dist;
if (!prefix.startsWith(".") && !isAbsolute(prefix)) prefix = `./${prefix}`;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, embeddedManifestSource([...files.keys()], prefix));
console.error(`embedded ${files.size} dashboard files into ${out}`);
