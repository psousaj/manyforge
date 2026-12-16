import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { openStorage } from "./database";
import { MIGRATIONS, migrate } from "./migrations";
import { PreviewIntentStore } from "./preview-intent-store";

const PROJECT = "prj_11111111-1111-4111-8111-111111111111";
const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);
const HASH = "1".repeat(64);
const HASH_2 = "2".repeat(64);
const HASH_3 = "3".repeat(64);

function fixture() {
  const sqlite = new Database(":memory:", { strict: true });
  sqlite.exec("PRAGMA foreign_keys = ON");
  migrate(sqlite, MIGRATIONS.slice(0, -2));
  sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${PROJECT}', 'x')`);
  return sqlite;
}

function preview(sqlite: Database, id: number, hash: string, digest: string, expiresAt: number): void {
  sqlite.query(`INSERT INTO previews (id, id_hash, project_id, digest, created_at, expires_at, deleted_at, slug)
    VALUES (?, ?, ?, ?, 0, ?, NULL, NULL)`).run(id, hash, PROJECT, digest, expiresAt);
}

function instance(sqlite: Database, id: string, generation: number, hash: string, digest: string, status: string, wasReady: number, expiresAt: number, createdAt = 1): void {
  sqlite.query(`INSERT INTO runtime_instances
    (id, project_id, kind, digest, preview_id_hash, preview_generation_id, env_revision, status, was_ready, created_at, updated_at, expires_at)
    VALUES (?, ?, 'preview', ?, ?, ?, 0, ?, ?, ?, ?, ?)`)
    .run(id, PROJECT, digest, hash, generation, status, wasReady, createdAt, createdAt, expiresAt);
}

describe("migration 0025_preview_runtime_intents", () => {
  test("is appended after 0024 and creates durable generation-scoped intents", () => {
    expect(MIGRATIONS.at(-3)?.id).toBe("0024_app_database_suspension_lifecycle");
    expect(MIGRATIONS.at(-2)?.id).toBe("0025_preview_runtime_intents");
    expect(MIGRATIONS.at(-1)?.id).toBe("0026_remove_managed_preview_retries");
    const sqlite = fixture();
    migrate(sqlite);
    expect(sqlite.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='preview_runtime_intents'",
    ).all()).toEqual([{ name: "preview_runtime_intents" }]);
    expect(sqlite.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='managed_preview_retries'",
    ).all()).toEqual([]);
    sqlite.close();
  });

  test("backfills retries and lost-ready previews from their latest instance deadlines", () => {
    const sqlite = fixture();
    preview(sqlite, 1, HASH, DIGEST, 50_000);
    preview(sqlite, 2, HASH_2, OTHER_DIGEST, 60_000);
    preview(sqlite, 3, HASH_3, DIGEST, 60_000);
    instance(sqlite, "rin_retry_old", 1, HASH, DIGEST, "destroyed", 1, 40_000);
    instance(sqlite, "rin_retry_new", 1, HASH, DIGEST, "destroyed", 1, 30_000, 2);
    instance(sqlite, "rin_lost_ready", 2, HASH_2, OTHER_DIGEST, "lost", 1, 25_000);
    sqlite.query(`INSERT INTO managed_preview_retries
      (preview_id_hash, preview_generation_id, project_id, digest, expires_at, updated_at)
      VALUES (?, 1, ?, ?, 50_000, 3)`).run(HASH, PROJECT, DIGEST);
    // No runtime instance: this retry must not produce a durable runtime intent.
    sqlite.query(`INSERT INTO managed_preview_retries
      (preview_id_hash, preview_generation_id, project_id, digest, expires_at, updated_at)
      VALUES (?, 3, ?, ?, 60_000, 4)`).run(HASH_3, PROJECT, DIGEST);

    migrate(sqlite, MIGRATIONS.slice(0, -1));

    expect(sqlite.query("SELECT preview_generation_id, instance_deadline FROM preview_runtime_intents ORDER BY preview_generation_id").all())
      .toEqual([
        { preview_generation_id: 1, instance_deadline: 30_000 },
        { preview_generation_id: 2, instance_deadline: 25_000 },
      ]);
    expect(sqlite.query("SELECT preview_id_hash FROM managed_preview_retries ORDER BY preview_id_hash").all())
      .toEqual([{ preview_id_hash: HASH }]);
    migrate(sqlite);
    expect(sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='managed_preview_retries'").all()).toEqual([]);
    expect(sqlite.query("SELECT preview_generation_id, instance_deadline FROM preview_runtime_intents ORDER BY preview_generation_id").all())
      .toEqual([
        { preview_generation_id: 1, instance_deadline: 30_000 },
        { preview_generation_id: 2, instance_deadline: 25_000 },
      ]);
    sqlite.close();
  });
});

describe("PreviewIntentStore", () => {
  test("does not accept a deleted or expired preview generation", () => {
    let now = 100;
    const storage = openStorage(":memory:");
    storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${PROJECT}', 'x')`);
    storage.sqlite.exec(`
      INSERT INTO previews (id, id_hash, project_id, digest, created_at, expires_at, deleted_at, slug)
      VALUES (1, '${HASH}', '${PROJECT}', '${DIGEST}', 0, 2000, NULL, NULL),
             (2, '${HASH_2}', '${PROJECT}', '${DIGEST}', 0, 1000, NULL, NULL),
             (3, '${HASH_3}', '${PROJECT}', '${DIGEST}', 0, 2000, 50, NULL)
    `);
    const intents = new PreviewIntentStore(storage.db, { clock: () => now });
    const args = (generation: number, hash: string) => ({
      previewGenerationId: generation,
      previewIdHash: hash,
      projectId: PROJECT,
      digest: DIGEST,
      instanceDeadline: 900,
    });

    expect(intents.acceptPreviewIntent(args(1, HASH))).toBe(true);
    now = 1000;
    expect(intents.acceptPreviewIntent(args(2, HASH_2))).toBe(false);
    expect(intents.acceptPreviewIntent(args(3, HASH_3))).toBe(false);
    storage.close();
  });

  test("never increases an accepted deadline except through explicit restart replacement", () => {
    const storage = openStorage(":memory:");
    storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${PROJECT}', 'x')`);
    storage.sqlite.exec(`
      INSERT INTO previews (id, id_hash, project_id, digest, created_at, expires_at, deleted_at, slug)
      VALUES (1, '${HASH}', '${PROJECT}', '${DIGEST}', 0, 10000, NULL, NULL)
    `);
    const intents = new PreviewIntentStore(storage.db, { clock: () => 100 });
    const input = (instanceDeadline: number) => ({
      previewGenerationId: 1,
      previewIdHash: HASH,
      projectId: PROJECT,
      digest: DIGEST,
      instanceDeadline,
    });

    expect(intents.acceptPreviewIntent(input(5000))).toBe(true);
    expect(intents.acceptPreviewIntent(input(8000))).toBe(true);
    expect(intents.previewIntents()).toMatchObject([{ previewGenerationId: 1, instanceDeadline: 5000 }]);
    expect(intents.replaceIntentDeadlineOnExplicitRestart(1, 9000)).toBe(true);
    expect(intents.previewIntents()).toMatchObject([{ previewGenerationId: 1, instanceDeadline: 9000 }]);
    expect(() => storage.sqlite.exec("UPDATE preview_runtime_intents SET instance_deadline = 9500 WHERE preview_generation_id = 1"))
      .toThrow(/deadline cannot increase/);
    storage.close();
  });

  test("insert triggers refuse mismatched identity and deadlines beyond preview expiry", () => {
    const storage = openStorage(":memory:");
    storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${PROJECT}', 'x')`);
    storage.sqlite.exec(`
      INSERT INTO previews (id, id_hash, project_id, digest, created_at, expires_at, deleted_at, slug)
      VALUES (1, '${HASH}', '${PROJECT}', '${DIGEST}', 0, 1000, NULL, NULL)
    `);
    expect(() => storage.sqlite.exec(`
      INSERT INTO preview_runtime_intents
        (preview_generation_id, preview_id_hash, project_id, digest, instance_deadline, created_at, updated_at)
      VALUES (1, '${HASH_2}', '${PROJECT}', '${DIGEST}', 900, 1, 1)
    `)).toThrow(/does not match preview identity/);
    expect(() => storage.sqlite.exec(`
      INSERT INTO preview_runtime_intents
        (preview_generation_id, preview_id_hash, project_id, digest, instance_deadline, created_at, updated_at)
      VALUES (1, '${HASH}', '${PROJECT}', '${DIGEST}', 1001, 1, 1)
    `)).toThrow(/does not match preview identity/);
    storage.sqlite.exec(`
      INSERT INTO preview_runtime_intents
        (preview_generation_id, preview_id_hash, project_id, digest, instance_deadline, created_at, updated_at)
      VALUES (1, '${HASH}', '${PROJECT}', '${DIGEST}', 900, 1, 1)
    `);
    expect(() => storage.sqlite.exec(`UPDATE preview_runtime_intents SET digest = '${OTHER_DIGEST}' WHERE preview_generation_id = 1`))
      .toThrow(/identity is immutable/);
    storage.close();
  });
});
