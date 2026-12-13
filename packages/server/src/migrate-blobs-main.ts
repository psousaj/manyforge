/** Entry point of `manyforge migrate-blobs` (see `migrate-blobs.ts`). */
import { runMigrateBlobs } from "./migrate-blobs";

const code = await runMigrateBlobs({
  env: process.env,
  // Bun.argv: runtime, script, then (in the container wrapper) the subcommand, then its flags.
  args: Bun.argv.slice(2).filter((arg) => arg !== "migrate-blobs" && !/(^|\/)migrate-blobs-main\.ts$/.test(arg)),
  log: (line) => console.log(line),
});
process.exit(code);
