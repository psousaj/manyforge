import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthStore, openStorage } from "@manyforge/storage";

const MAIN = fileURLToPath(new URL("./unlock-main.ts", import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function dataRoot(withDatabase = true): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-unlock-")));
  await chmod(dir, 0o700);
  dirs.push(dir);
  if (withDatabase) openStorage(join(dir, "manyforge.db")).close();
  return dir;
}

async function run(env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, "run", MAIN], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", ...env } });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe("manyforge unlock", () => {
  test("records an unlock in the audit log of the data root, which a running server picks up", async () => {
    const root = await dataRoot();
    const { stdout, code } = await run({ MANYFORGE_DATA_ROOT: root });
    expect(code).toBe(0);
    expect(stdout).toContain("unlocked");
    const storage = openStorage(join(root, "manyforge.db"));
    try {
      const store = new OAuthStore(storage.db);
      expect(store.latestUnlockId()).toBeGreaterThan(0);
      expect(storage.sqlite.query("SELECT event FROM oauth_audit").all()).toEqual([{ event: "unlock" }]);
    } finally {
      storage.close();
    }
  });

  test("running it twice records two unlocks", async () => {
    const root = await dataRoot();
    await run({ MANYFORGE_DATA_ROOT: root });
    await run({ MANYFORGE_DATA_ROOT: root });
    const storage = openStorage(join(root, "manyforge.db"));
    try {
      expect(storage.sqlite.query("SELECT count(*) AS n FROM oauth_audit WHERE event = 'unlock'").get()).toEqual({ n: 2 });
    } finally {
      storage.close();
    }
  });

  test("needs MANYFORGE_DATA_ROOT, an existing database, and creates nothing otherwise", async () => {
    const missing = await run({});
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("MANYFORGE_DATA_ROOT is required");
    const relative = await run({ MANYFORGE_DATA_ROOT: "relative/dir" });
    expect(relative.code).toBe(2);
    const empty = await dataRoot(false);
    const noDb = await run({ MANYFORGE_DATA_ROOT: empty });
    expect(noDb.code).toBe(2);
    expect(noDb.stderr).toContain("no ManyForge database");
    expect(await Bun.file(join(empty, "manyforge.db")).exists()).toBe(false);
  });
});
