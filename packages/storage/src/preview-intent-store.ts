import { sql } from "drizzle-orm";
import { clientOf, type StorageDb } from "./database";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type PreviewRuntimeIntent = {
  readonly previewGenerationId: number;
  readonly previewIdHash: string;
  readonly projectId: string;
  readonly digest: string;
  readonly instanceDeadline: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type PreviewIntentStoreOptions = { readonly clock?: () => number };
type Row = Record<string, unknown>;
type Tx = Parameters<Parameters<StorageDb["transaction"]>[0]>[0];

function check(ok: boolean, message: string): void {
  if (!ok) throw new RangeError(message);
}

function intentOf(row: Row): PreviewRuntimeIntent {
  return Object.freeze({
    previewGenerationId: row.preview_generation_id as number,
    previewIdHash: row.preview_id_hash as string,
    projectId: row.project_id as string,
    digest: row.digest as string,
    instanceDeadline: row.instance_deadline as number,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  });
}

/** Durable, generation-scoped preview recovery intent (migration 0025). */
export class PreviewIntentStore {
  readonly #db: StorageDb;
  readonly #client: ReturnType<typeof clientOf>;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: PreviewIntentStoreOptions = {}) {
    this.#db = db;
    this.#client = clientOf(db);
    this.#clock = options.clock ?? Date.now;
  }

  #now(): number {
    const now = this.#clock();
    check(Number.isSafeInteger(now) && now >= 0, "clock() must return a non-negative safe integer of epoch milliseconds");
    return now;
  }

  #checkGeneration(previewGenerationId: number): void {
    check(Number.isSafeInteger(previewGenerationId) && previewGenerationId >= 1, "previewGenerationId must be positive");
  }

  #rows<T = Row>(text: string, ...params: Array<string | number | null>): T[] {
    return this.#client.query<T, Array<string | number | null>>(text).all(...params);
  }

  /** Records work only while that exact preview generation remains live; repeated admission can only shorten its lifetime. */
  acceptPreviewIntent(input: {
    readonly previewGenerationId: number;
    readonly previewIdHash: string;
    readonly projectId: string;
    readonly digest: string;
    readonly instanceDeadline: number;
  }): boolean {
    this.#checkGeneration(input.previewGenerationId);
    check(SHA256_HEX.test(input.previewIdHash), "previewIdHash must be 64 lowercase hex characters");
    check(PROJECT_ID.test(input.projectId), "projectId is not a valid identifier");
    check(SHA256_HEX.test(input.digest), "digest must be 64 lowercase hex characters");
    check(Number.isSafeInteger(input.instanceDeadline) && input.instanceDeadline >= 0, "instanceDeadline must be a non-negative safe integer");
    const now = this.#now();
    const result = this.#client.query(`INSERT INTO preview_runtime_intents
        (preview_generation_id, preview_id_hash, project_id, digest, instance_deadline, created_at, updated_at)
      SELECT p.id, p.id_hash, p.project_id, p.digest, ?, ?, ?
      FROM previews p
      WHERE p.id = ? AND p.id_hash = ? AND p.project_id = ? AND p.digest = ?
        AND p.deleted_at IS NULL AND p.expires_at > ? AND ? <= p.expires_at
      ON CONFLICT (preview_generation_id) DO UPDATE SET
        instance_deadline = min(preview_runtime_intents.instance_deadline, excluded.instance_deadline),
        updated_at = CASE
          WHEN excluded.instance_deadline < preview_runtime_intents.instance_deadline
          THEN max(preview_runtime_intents.updated_at, excluded.updated_at)
          ELSE preview_runtime_intents.updated_at
        END
      WHERE preview_runtime_intents.preview_id_hash = excluded.preview_id_hash
        AND preview_runtime_intents.project_id = excluded.project_id
        AND preview_runtime_intents.digest = excluded.digest`)
      .run(input.instanceDeadline, now, now, input.previewGenerationId, input.previewIdHash, input.projectId, input.digest, now, input.instanceDeadline);
    return result.changes > 0;
  }

  previewIntents(projectId?: string): PreviewRuntimeIntent[] {
    if (projectId !== undefined) check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    const rows = projectId === undefined
      ? this.#rows("SELECT * FROM preview_runtime_intents ORDER BY created_at, preview_generation_id")
      : this.#rows("SELECT * FROM preview_runtime_intents WHERE project_id = ? ORDER BY created_at, preview_generation_id", projectId);
    return rows.map(intentOf);
  }

  dropPreviewIntent(
    generationId: number,
    expected?: { readonly instanceDeadline: number; readonly updatedAt?: number },
  ): boolean {
    this.#checkGeneration(generationId);
    if (expected !== undefined) {
      const result = expected.updatedAt === undefined
        ? this.#client.query(
            "DELETE FROM preview_runtime_intents WHERE preview_generation_id = ? AND instance_deadline = ?",
          ).run(generationId, expected.instanceDeadline)
        : this.#client.query(
            "DELETE FROM preview_runtime_intents WHERE preview_generation_id = ? AND instance_deadline = ? AND updated_at = ?",
          ).run(generationId, expected.instanceDeadline, expected.updatedAt);
      return result.changes > 0;
    }
    return this.#client.query("DELETE FROM preview_runtime_intents WHERE preview_generation_id = ?").run(generationId).changes > 0;
  }

  /** Explicit restart is the sole path allowed to replace an intent with a later deadline. */
  replaceIntentDeadlineOnExplicitRestart(generationId: number, deadline: number): boolean {
    this.#checkGeneration(generationId);
    check(Number.isSafeInteger(deadline) && deadline >= 0, "deadline must be a non-negative safe integer");
    const requestedAt = this.#now();
    let inserted = false;
    this.#db.transaction((tx) => {
      const preview = this.#client.query<{ id: number; id_hash: string; project_id: string; digest: string }, [number, number, number]>(
        `SELECT id, id_hash, project_id, digest FROM previews
         WHERE id = ? AND deleted_at IS NULL AND expires_at > ? AND ? <= expires_at`,
      ).get(generationId, requestedAt, deadline);
      if (preview === null || preview === undefined) return;
      const previous = this.#client.query<{ updated_at: number }, [number]>(
        "SELECT updated_at FROM preview_runtime_intents WHERE preview_generation_id = ?",
      ).get(generationId);
      const now = Math.max(requestedAt, (previous?.updated_at ?? -1) + 1);
      tx.run(sql`DELETE FROM preview_runtime_intents WHERE preview_generation_id = ${generationId}`);
      tx.run(sql`INSERT INTO preview_runtime_intents
        (preview_generation_id, preview_id_hash, project_id, digest, instance_deadline, created_at, updated_at)
        VALUES (${preview.id}, ${preview.id_hash}, ${preview.project_id}, ${preview.digest}, ${deadline}, ${now}, ${now})`);
      inserted = true;
    }, { behavior: "immediate" });
    return inserted;
  }
}
