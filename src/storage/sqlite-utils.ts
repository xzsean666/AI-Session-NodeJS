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
      typeof __filename !== "undefined" ? __filename : path.join(process.cwd(), "package.json");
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
