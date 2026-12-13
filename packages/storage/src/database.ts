import { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "./migrations";
import * as schema from "./schema";

export type StorageDb = BunSQLiteDatabase<typeof schema>;

/**
 * The bun:sqlite connection under a storage database handle, for reads that need row objects (drizzle's raw `sql`
 * reads return value arrays). Throws if `db` is a transaction handle: stores that need it take the database itself.
 */
export function clientOf(db: StorageDb): Database {
  const client = (db as unknown as { $client?: Database }).$client;
  if (client === undefined) throw new TypeError("a storage database (not a transaction) is required");
  return client;
}

export type Storage = {
  readonly db: StorageDb;
  /** Underlying handle, exposed for diagnostics and tests only. */
  readonly sqlite: Database;
  close(): void;
};

/**
 * Opens (creating if needed) a SQLite control-plane database, enforces foreign
 * keys, and applies pending migrations. Use ":memory:" or a caller-owned path.
 */
export function openStorage(path: string): Storage {
  const sqlite = new Database(path, { create: true, strict: true });
  try {
    sqlite.exec("PRAGMA foreign_keys = ON");
    sqlite.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      sqlite.exec("PRAGMA journal_mode = WAL");
      sqlite.exec("PRAGMA synchronous = FULL");
    }
    const fk = sqlite.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
    if (fk?.foreign_keys !== 1) {
      throw new Error("SQLite foreign key enforcement could not be enabled");
    }
    migrate(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return {
    db: drizzle(sqlite, { schema }),
    sqlite,
    close: () => sqlite.close(),
  };
}
