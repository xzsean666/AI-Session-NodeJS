import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import type { IStorage, ListSessionsOptions } from "./storage.js";
import type { SessionData } from "../types/session.js";
import { ConflictError, SessionNotFoundError, InvalidRequestError, StorageError } from "../types/errors.js";

// Safe node:sqlite import compatible with dual ESM/CJS builds
function getDatabaseSyncClass(): any {
  try {
    const entryPath = typeof __filename !== "undefined"
      ? __filename
      : path.join(process.cwd(), "package.json");
    const req = createRequire(entryPath);
    const mod = req("node:sqlite");
    return mod.DatabaseSync;
  } catch (err: unknown) {
    throw new StorageError("Failed to load built-in node:sqlite module (requires Node.js >= 22.5.0)", {
      cause: err,
    });
  }
}

export interface SQLiteStorageOptions {
  /**
   * Path to the SQLite database file. Defaults to './data/ai-session.db'.
   * Use ':memory:' for an in-memory SQLite database.
   */
  dbPath?: string;
}

/**
 * SQLite storage implementation using Node.js built-in `node:sqlite` (Node >= 22.5.0).
 * Persists session envelopes and append-only message rows.
 * Knowledge base persistence lives in the dedicated `SQLiteKnowledgeStore`.
 */
export class SQLiteStorage implements IStorage {
  public readonly dbPath: string;
  private db: any;
  private readonly statements = new Map<string, any>();

  constructor(options: SQLiteStorageOptions = {}) {
    this.dbPath = options.dbPath ?? "./data/ai-session.db";

    if (this.dbPath !== ":memory:") {
      const dir = path.dirname(path.resolve(this.dbPath));
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    try {
      const DatabaseSync = getDatabaseSyncClass();
      this.db = new DatabaseSync(this.dbPath);
    } catch (err: unknown) {
      throw new StorageError(`Failed to initialize SQLite database at ${this.dbPath}`, {
        cause: err,
      });
    }

    this.initTables();
  }

  private getStatement(sql: string): any {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * Expose the underlying `DatabaseSync` instance so companion stores
   * (such as `SQLiteMemoryStorage` and `SQLiteKnowledgeStore`) can share a single connection and avoid WAL lock contention.
   */
  getRawDatabase(): any {
    return this.db;
  }

  /**
   * Get the schema version for a component (defaults to `session_storage`) from `ai_schema_migrations`.
   */
  getSchemaVersion(component: string = "session_storage"): number {
    try {
      const row = this.db
        .prepare("SELECT version FROM ai_schema_migrations WHERE component = ?")
        .get(component) as { version?: number } | undefined;
      return Number(row?.version ?? 0);
    } catch {
      return 0;
    }
  }

  /**
   * Set the schema version for `session_storage` in `ai_schema_migrations`.
   */
  setSchemaVersion(version: number): void {
    const safeVersion = Math.max(0, Math.floor(version));
    this.db
      .prepare(
        `INSERT INTO ai_schema_migrations (component, version, applied_at)
         VALUES ('session_storage', ?, ?)
         ON CONFLICT(component) DO UPDATE SET version = excluded.version, applied_at = excluded.applied_at`
      )
      .run(safeVersion, Date.now());
  }

  private initTables(): void {
    // Enable WAL mode, foreign keys, and performance PRAGMAs for concurrent access
    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA cache_size = -64000;");
      this.db.exec("PRAGMA temp_store = MEMORY;");
      this.db.exec("PRAGMA foreign_keys = ON;");
    } catch {
      // ignore unsupported pragmas in restricted environments
    }

    // 1. Session storage table (lightweight envelope; messages live in `ai_session_messages`)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_sessions (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON ai_sessions(updated_at);
    `);

    // 1b. Append-only normalized message rows table (O(delta) appends, backwards-compatible with legacy JSON)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_session_messages (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        role TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_session_messages_lookup
        ON ai_session_messages(user_id, session_id, seq ASC);
    `);

    // 2. Independent component schema migration tracking (single source of truth)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_schema_migrations (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    this.db
      .prepare(
        `INSERT INTO ai_schema_migrations (component, version, applied_at)
         VALUES ('session_storage', 2, ?)
         ON CONFLICT(component) DO UPDATE SET
           version = MAX(ai_schema_migrations.version, excluded.version),
           applied_at = excluded.applied_at`
      )
      .run(Date.now());
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error if transaction already closed
      }
      throw err;
    }
  }

  private serializeEnvelope(session: SessionData): string {
    return JSON.stringify({
      ...session,
      messages: [],
    });
  }

  private hydrateSession(rawData: string): SessionData {
    const session = JSON.parse(rawData) as SessionData;
    const rows = this.getStatement(`
      SELECT payload FROM ai_session_messages
      WHERE user_id = ? AND session_id = ?
      ORDER BY seq ASC
    `).all(session.userId, session.sessionId) as Array<{ payload: string }>;

    if (rows.length > 0) {
      session.messages = rows.map((r) => JSON.parse(r.payload));
    }
    return session;
  }

  /**
   * Synchronizes normalized `ai_session_messages` rows inside an active transaction.
   * Performs O(delta) append-only inserts when the existing message prefix is unchanged;
   * otherwise cleanly replaces rows (e.g. rollback, clearHistory, or legacy migration).
   */
  private syncSessionMessages(
    userId: string,
    sessionId: string,
    messages: SessionData["messages"]
  ): void {
    const stats = this.getStatement(`
      SELECT COUNT(*) AS cnt, MAX(seq) AS max_seq
      FROM ai_session_messages
      WHERE user_id = ? AND session_id = ?
    `).get(userId, sessionId) as { cnt: number; max_seq: number | null };

    const existingCount = Number(stats?.cnt ?? 0);
    const maxSeq = stats?.max_seq ?? -1;

    const insertStmt = this.getStatement(`
      INSERT INTO ai_session_messages (user_id, session_id, seq, id, role, payload, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    if (messages.length === 0) {
      if (existingCount > 0) {
        this.getStatement(`
          DELETE FROM ai_session_messages WHERE user_id = ? AND session_id = ?
        `).run(userId, sessionId);
      }
      return;
    }

    let startSeq = 0;
    let canAppend = false;

    if (existingCount === 0) {
      canAppend = true;
      startSeq = 0;
    } else if (messages.length >= existingCount && maxSeq === existingCount - 1) {
      const lastRow = this.getStatement(`
        SELECT id FROM ai_session_messages WHERE user_id = ? AND session_id = ? AND seq = ?
      `).get(userId, sessionId, existingCount - 1) as { id?: string } | undefined;
      const firstRow =
        existingCount > 1
          ? (this.getStatement(`
              SELECT id FROM ai_session_messages WHERE user_id = ? AND session_id = ? AND seq = 0
            `).get(userId, sessionId) as { id?: string } | undefined)
          : lastRow;

      const lastMsgId = messages[existingCount - 1]?.id;
      const firstMsgId = messages[0]?.id;
      if (
        Boolean(lastMsgId) &&
        Boolean(firstMsgId) &&
        lastRow?.id === lastMsgId &&
        firstRow?.id === firstMsgId
      ) {
        canAppend = true;
        startSeq = existingCount;
      }
    }

    if (!canAppend) {
      this.getStatement(`
        DELETE FROM ai_session_messages WHERE user_id = ? AND session_id = ?
      `).run(userId, sessionId);
      startSeq = 0;
    }

    for (let seq = startSeq; seq < messages.length; seq++) {
      const msg = messages[seq];
      insertStmt.run(
        userId,
        sessionId,
        seq,
        msg.id ?? "",
        msg.role ?? "user",
        JSON.stringify(msg),
        typeof msg.createdAt === "number" ? msg.createdAt : Date.now()
      );
    }
  }

  /**
   * Append one or more messages directly to `ai_session_messages` in O(delta) time
   * without rewriting existing message rows.
   */
  async appendMessages(
    userId: string,
    sessionId: string,
    messages: SessionData["messages"]
  ): Promise<void> {
    if (!userId || !sessionId) {
      throw new InvalidRequestError("appendMessages requires valid userId and sessionId");
    }
    if (!messages || messages.length === 0) {
      return;
    }

    try {
      this.runInTransaction(() => {
        const exists = this.getStatement(`
          SELECT 1 FROM ai_sessions WHERE user_id = ? AND session_id = ?
        `).get(userId, sessionId);
        if (!exists) {
          throw new SessionNotFoundError(userId, sessionId);
        }

        const stats = this.getStatement(`
          SELECT COALESCE(MAX(seq), -1) AS max_seq
          FROM ai_session_messages
          WHERE user_id = ? AND session_id = ?
        `).get(userId, sessionId) as { max_seq: number };

        let seq = Number(stats?.max_seq ?? -1) + 1;
        const insertStmt = this.getStatement(`
          INSERT INTO ai_session_messages (user_id, session_id, seq, id, role, payload, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        let lastCreatedAt = Date.now();
        for (const msg of messages) {
          const ts = typeof msg.createdAt === "number" ? msg.createdAt : Date.now();
          insertStmt.run(
            userId,
            sessionId,
            seq++,
            msg.id ?? "",
            msg.role ?? "user",
            JSON.stringify(msg),
            ts
          );
          lastCreatedAt = ts;
        }
        this.getStatement(`
          UPDATE ai_sessions SET updated_at = ? WHERE user_id = ? AND session_id = ?
        `).run(Math.max(Date.now(), lastCreatedAt), userId, sessionId);
      });
    } catch (err: unknown) {
      if (err instanceof SessionNotFoundError) {
        throw err;
      }
      throw new StorageError(`Failed to append messages for session ${sessionId} in SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Returns the number of rows currently stored in `ai_session_messages` for a session.
   */
  getMessageRowCount(userId: string, sessionId: string): number {
    const row = this.getStatement(`
      SELECT COUNT(*) AS cnt FROM ai_session_messages WHERE user_id = ? AND session_id = ?
    `).get(userId, sessionId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  /**
   * Save a new session or overwrite an existing session.
   */
  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    const json = this.serializeEnvelope(session);
    const stmt = this.getStatement(`
      INSERT INTO ai_sessions (user_id, session_id, data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, session_id) DO UPDATE SET
        data = excluded.data,
        updated_at = excluded.updated_at
    `);

    try {
      this.runInTransaction(() => {
        stmt.run(
          session.userId,
          session.sessionId,
          json,
          session.createdAt,
          session.updatedAt
        );
        this.syncSessionMessages(session.userId, session.sessionId, session.messages);
      });
    } catch (err: unknown) {
      throw new StorageError(`Failed to save session ${session.sessionId} in SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Atomically save `session` only if the stored JSON `$.version` matches `expectedVersion ?? 0`.
   */
  async compareAndSwapSession(session: SessionData, expectedVersion?: number): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    const expected = expectedVersion ?? 0;
    const json = this.serializeEnvelope(session);
    const stmt = this.getStatement(`
      INSERT INTO ai_sessions (user_id, session_id, data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, session_id) DO UPDATE SET
        data = excluded.data,
        updated_at = excluded.updated_at
      WHERE COALESCE(json_extract(ai_sessions.data, '$.version'), 0) = ?
    `);

    try {
      this.runInTransaction(() => {
        const info = stmt.run(
          session.userId,
          session.sessionId,
          json,
          session.createdAt,
          session.updatedAt,
          expected
        ) as { changes?: number };

        if ((info?.changes ?? 0) === 0) {
          const cur = this.getStatement(
            `SELECT COALESCE(json_extract(data, '$.version'), 0) AS ver FROM ai_sessions WHERE user_id = ? AND session_id = ?`
          ).get(session.userId, session.sessionId) as { ver?: number } | undefined;
          throw new ConflictError(session.userId, session.sessionId, {
            expectedVersion: expected,
            actualVersion: typeof cur?.ver === "number" ? cur.ver : undefined,
          });
        }

        this.syncSessionMessages(session.userId, session.sessionId, session.messages);
      });
    } catch (err: unknown) {
      if (err instanceof ConflictError) {
        throw err;
      }
      throw new StorageError(`Failed to compare-and-swap session ${session.sessionId} in SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Load session data by userId and sessionId.
   */
  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }

    const stmt = this.getStatement(`
      SELECT data FROM ai_sessions WHERE user_id = ? AND session_id = ?
    `);

    try {
      const row = stmt.get(userId, sessionId) as { data: string } | undefined;
      if (!row || !row.data) {
        return null;
      }
      return this.hydrateSession(row.data);
    } catch (err: unknown) {
      throw new StorageError(`Failed to load session ${sessionId} from SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Update an existing session.
   */
  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    const json = this.serializeEnvelope(session);
    const checkStmt = this.getStatement(`
      SELECT 1 FROM ai_sessions WHERE user_id = ? AND session_id = ?
    `);
    const updateStmt = this.getStatement(`
      UPDATE ai_sessions
      SET data = ?, updated_at = ?
      WHERE user_id = ? AND session_id = ?
    `);

    try {
      this.runInTransaction(() => {
        const exists = checkStmt.get(session.userId, session.sessionId);
        if (!exists) {
          throw new SessionNotFoundError(session.userId, session.sessionId);
        }
        updateStmt.run(json, session.updatedAt, session.userId, session.sessionId);
        this.syncSessionMessages(session.userId, session.sessionId, session.messages);
      });
    } catch (err: unknown) {
      if (err instanceof SessionNotFoundError) {
        throw err;
      }
      throw new StorageError(`Failed to update session ${session.sessionId} in SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Delete a session by userId and sessionId.
   */
  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }

    const delMsgsStmt = this.getStatement(`
      DELETE FROM ai_session_messages WHERE user_id = ? AND session_id = ?
    `);
    const delSessionStmt = this.getStatement(`
      DELETE FROM ai_sessions WHERE user_id = ? AND session_id = ?
    `);

    try {
      return this.runInTransaction(() => {
        delMsgsStmt.run(userId, sessionId);
        const info = delSessionStmt.run(userId, sessionId);
        return (info.changes ?? 0) > 0;
      });
    } catch (err: unknown) {
      throw new StorageError(`Failed to delete session ${sessionId} from SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * List all sessions belonging to a specific userId with optional filtering and pagination.
   */
  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    if (!userId) {
      return [];
    }

    let sql = `SELECT data FROM ai_sessions WHERE user_id = ?`;
    const params: any[] = [userId];

    if (options?.search) {
      const escaped = options.search.replace(/[%_\\]/g, "\\$&");
      const pattern = `%${escaped}%`;
      sql += ` AND (
        session_id LIKE ? ESCAPE '\\'
        OR data LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM ai_session_messages m
          WHERE m.user_id = ai_sessions.user_id
            AND m.session_id = ai_sessions.session_id
            AND m.payload LIKE ? ESCAPE '\\'
        )
      )`;
      params.push(pattern, pattern, pattern);
    }

    const sortCol = options?.sortBy === "createdAt" ? "created_at" : "updated_at";
    const sortDir = options?.sortOrder === "asc" ? "ASC" : "DESC";
    sql += ` ORDER BY ${sortCol} ${sortDir}`;

    if (options?.limit !== undefined && options.limit >= 0) {
      sql += ` LIMIT ?`;
      params.push(options.limit);
      if (options?.offset !== undefined && options.offset > 0) {
        sql += ` OFFSET ?`;
        params.push(options.offset);
      }
    } else if (options?.offset !== undefined && options.offset > 0) {
      sql += ` LIMIT -1 OFFSET ?`;
      params.push(options.offset);
    }

    const stmt = this.getStatement(sql);

    try {
      const rows = stmt.all(...params) as Array<{ data: string }>;
      return rows.map((r) => this.hydrateSession(r.data));
    } catch (err: unknown) {
      throw new StorageError(`Failed to list sessions for user ${userId} from SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Clear all sessions from SQLite storage.
   */
  async clear(): Promise<void> {
    this.db.exec("DELETE FROM ai_sessions;");
  }

  /**
   * Close the database connection.
   */
  close(): void {
    this.statements.clear();
    this.db.close();
  }
}
