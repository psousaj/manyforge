/**
 * `manyforge unlock` (or `bun run unlock`): clears the OAuth login lockout of a running (or stopped)
 * server by appending an `unlock` row to the audit log in `MANYFORGE_DATA_ROOT/manyforge.db`.
 *
 * The server checks the log on every login request and replays it at startup, so this works without a
 * token, a network call or a restart. It needs only the data root, like the server itself, so access to
 * that directory is the authority: whoever can write the database can already do anything.
 * It never creates a database; run it where the server's data root is.
 */
import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { OAuthStore, openStorage } from "@manyforge/storage";

const root = process.env.MANYFORGE_DATA_ROOT;
if (root === undefined || root === "") {
  console.error("MANYFORGE_DATA_ROOT is required");
  process.exit(2);
}
if (!isAbsolute(root) || resolve(root) !== root) {
  console.error("MANYFORGE_DATA_ROOT must be a normalized absolute path");
  process.exit(2);
}
const databasePath = join(root, "manyforge.db");
if (!(await stat(databasePath).then((info) => info.isFile(), () => false))) {
  console.error("no ManyForge database at MANYFORGE_DATA_ROOT; run this where the server's data directory is");
  process.exit(2);
}
const storage = openStorage(databasePath);
try {
  new OAuthStore(storage.db).audit({ event: "unlock" });
} finally {
  storage.close();
}
console.log("unlocked: the OAuth login lockout is cleared (recorded in the audit log)");
