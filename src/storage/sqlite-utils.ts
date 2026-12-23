import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { StorageError } from "../types/errors.js";

/** Default LRU upper bound for cached SQLite prepared statements. */
export const MAX_CACHED_STATEMENTS = 128;

/**
 * Safely loads Node.js built-in `node:sqlite` (`DatabaseSync`) in a way that
 * works across dual ESM/CJS builds (requires Node.js >= 22.5.0).
 */
export function loadNodeSqlite(): any {
  try {
    const entryPath =
      typeof __filename !== "undefined" && path.isAbsolute(__filename)
        ? __filename
        : path.join(process.cwd(), "package.json");
    const req = createRequire(entryPath);
    const mod = req("node:sqlite");
    return mod.DatabaseSync;
  } catch (err: unknown) {
    throw new StorageError(
      "Failed to load built-in node:sqlite module (requires Node.js >= 22.5.0)",
      { cause: err }
    );
  }
}

/**
 * Ensures the parent directory exists (unless `:memory:`) and opens a `DatabaseSync` handle.
 */
export function openSQLiteDatabase(
  dbPath: string,
  errorMessage: string = `Failed to initialize SQLite database at ${dbPath}`
): any {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(path.resolve(dbPath));
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const DatabaseSync = loadNodeSqlite();
  try {
    return new DatabaseSync(dbPath);
  } catch (err: unknown) {
    throw new StorageError(errorMessage, { cause: err });
  }
}

/**
 * Prepared statement cache with optional LRU eviction (Map insertion order).
 */
export class StatementCache {
  private readonly statements = new Map<string, any>();

  constructor(
    private readonly db: any,
    private readonly maxSize?: number
  ) {}

  get(sql: string): any {
    let stmt = this.statements.get(sql);
    if (stmt) {
      if (this.maxSize !== undefined) {
        // Refresh LRU position
        this.statements.delete(sql);
        this.statements.set(sql, stmt);
      }
      return stmt;
    }

    if (this.maxSize !== undefined && this.statements.size >= this.maxSize) {
      const oldestKey = this.statements.keys().next().value;
      if (oldestKey !== undefined) {
        this.statements.delete(oldestKey);
      }
    }

    stmt = this.db.prepare(sql);
    this.statements.set(sql, stmt);
    return stmt;
  }

  clear(): void {
    this.statements.clear();
  }
}

/**
 * Executes `fn` inside an IMMEDIATE SQLite transaction, rolling back on error.
 */
export function runInTransaction<T>(
  db: any,
  fn: () => T,
  beginSql: string = "BEGIN IMMEDIATE;"
): T {
  db.exec(beginSql);
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback error if transaction already closed
    }
    throw err;
  }
}

export type SQLiteCheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";

/**
 * Applies production SQLite PRAGMAs safely (ignoring unsupported ones in restricted runtimes).
 * Always enforces `foreign_keys = ON`, including on shared connections.
 */
export function applySQLitePragmas(db: any, ownsConnection: boolean): void {
  try {
    if (ownsConnection) {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA cache_size = -64000;");
      db.exec("PRAGMA temp_store = MEMORY;");
      db.exec("PRAGMA mmap_size = 268435456;");
    }
    db.exec("PRAGMA foreign_keys = ON;");
  } catch {
    // ignore unsupported pragmas in restricted environments
  }
}

/**
 * Runs a WAL checkpoint to flush committed frames back into the main database file.
 */
export function checkpointSQLite(db: any, mode: SQLiteCheckpointMode = "PASSIVE"): void {
  db.exec(`PRAGMA wal_checkpoint(${mode});`);
}

/**
 * Runs `PRAGMA optimize;` so SQLite refreshes query planner statistics.
 */
export function optimizeSQLite(db: any): void {
  db.exec("PRAGMA optimize;");
}

/**
 * Rebuilds the SQLite database file to reclaim free pages after large deletions.
 */
export function vacuumSQLite(db: any): void {
  db.exec("VACUUM;");
}

/**
 * Returns on-disk byte sizes for the SQLite database and its WAL sidecar file (if present).
 */
export function getSQLiteFileStats(dbPath?: string): {
  dbSizeBytes?: number;
  walSizeBytes?: number;
} {
  if (!dbPath || dbPath === ":memory:") {
    return {};
  }
  const safeSize = (p: string): number | undefined => {
    try {
      return fs.statSync(p).size;
    } catch {
      return undefined;
    }
  };
  return {
    dbSizeBytes: safeSize(dbPath),
    walSizeBytes: safeSize(`${dbPath}-wal`),
  };
}

/**
 * Validates and normalizes an optional FTS5 tokenizer choice (`"unicode61"` | `"trigram"`).
 */
export type SQLiteFtsTokenizer = "unicode61" | "trigram";

export function normalizeFtsTokenizer(tokenizer?: SQLiteFtsTokenizer): SQLiteFtsTokenizer {
  return tokenizer === "trigram" ? "trigram" : "unicode61";
}

/**
 * Fast non-cryptographic dual-lane fingerprint for O(1) prefix-change detection.
 * Used as an in-memory cache key before skipping SQLite row scans (never for security).
 */
export function computeFastPrefixFingerprint(payloads: string[], count: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < count; i++) {
    const s = payloads[i];
    h1 ^= s.length;
    h1 = Math.imul(h1, 0x01000193);
    for (let j = 0; j < s.length; j++) {
      const c = s.charCodeAt(j);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= c + j;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    h2 ^= 0xff;
    h2 = Math.imul(h2, 0xc2b2ae35);
  }
  return `${count}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}
