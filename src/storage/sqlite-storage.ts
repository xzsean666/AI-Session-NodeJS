import type {
  IStorage,
  ListSessionsOptions,
  ListSessionSummariesOptions,
  SessionSummaryData,
} from "./storage.js";
import type { SessionData } from "../types/session.js";
import { ConflictError, SessionNotFoundError, InvalidRequestError, StorageError } from "../types/errors.js";
import {
  applySQLitePragmas,
  checkpointSQLite,
  computeFastPrefixFingerprint,
  getSQLiteFileStats,
  MAX_CACHED_STATEMENTS,
  openSQLiteDatabase,
  optimizeSQLite,
  runInTransaction,
  StatementCache,
  vacuumSQLite,
  type SQLiteCheckpointMode,
} from "./sqlite-utils.js";

const SESSION_SCHEMA_VERSION = 3;
const MAX_PREFIX_CACHE_ENTRIES = 1024;

interface PrefixCacheEntry {
  count: number;
  fingerprint: string;
  lastId: string;
}

export interface SQLiteStorageStats {
  sessionCount: number;
  messageCount: number;
  dbSizeBytes?: number;
  walSizeBytes?: number;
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
 * Persists lightweight session envelopes (with indexed `version` column) and append-only message rows.
 * Knowledge base persistence lives in the dedicated `SQLiteKnowledgeStore`.
 */
export class SQLiteStorage implements IStorage {
  public readonly dbPath: string;
  private db: any;
  private readonly stmtCache: StatementCache;
  private readonly prefixCache = new Map<string, PrefixCacheEntry>();

  constructor(options: SQLiteStorageOptions = {}) {
    this.dbPath = options.dbPath ?? "./data/ai-session.db";
    this.db = openSQLiteDatabase(
      this.dbPath,
      `Failed to initialize SQLite database at ${this.dbPath}`
    );
    this.stmtCache = new StatementCache(this.db, MAX_CACHED_STATEMENTS);
    this.initTables();
  }

  private getStatement(sql: string): any {
    return this.stmtCache.get(sql);
  }

  private prefixCacheKey(userId: string, sessionId: string): string {
    return `${userId}\0${sessionId}`;
  }

  private setPrefixCache(userId: string, sessionId: string, entry: PrefixCacheEntry): void {
    const key = this.prefixCacheKey(userId, sessionId);
    if (this.prefixCache.has(key)) {
      this.prefixCache.delete(key);
    } else if (this.prefixCache.size >= MAX_PREFIX_CACHE_ENTRIES) {
      const oldest = this.prefixCache.keys().next().value;
      if (oldest !== undefined) {
        this.prefixCache.delete(oldest);
      }
    }
    this.prefixCache.set(key, entry);
  }

  private deletePrefixCache(userId: string, sessionId: string): void {
    this.prefixCache.delete(this.prefixCacheKey(userId, sessionId));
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
    applySQLitePragmas(this.db, true);

    // 1. Session storage table (lightweight envelope; `version` column avoids json_extract on CAS)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_sessions (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user_updated ON ai_sessions(user_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_user_created ON ai_sessions(user_id, created_at DESC);
    `);

    // 1b. Append-only normalized message rows table (single source of truth for messages).
    // PRIMARY KEY (user_id, session_id, seq) already covers (user_id, session_id, seq ASC) lookups.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_session_messages (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        role TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id, seq),
        FOREIGN KEY (user_id, session_id) REFERENCES ai_sessions(user_id, session_id) ON DELETE CASCADE
      );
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
         VALUES ('session_storage', ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           version = MAX(ai_schema_migrations.version, excluded.version),
           applied_at = excluded.applied_at`
      )
      .run(SESSION_SCHEMA_VERSION, Date.now());
  }

  private runInTransaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
  }

  private serializeEnvelope(session: SessionData): string {
    return JSON.stringify({
      ...session,
      messages: [],
    });
  }

  private hydrateSession(rawData: string, version?: number): SessionData {
    const session = JSON.parse(rawData) as SessionData;
    if (typeof version === "number" && (session.version === undefined || session.version !== version)) {
      session.version = version;
    }
    const rows = this.getStatement(`
      SELECT id, payload FROM ai_session_messages
      WHERE user_id = ? AND session_id = ?
      ORDER BY seq ASC
    `).all(session.userId, session.sessionId) as Array<{ id: string; payload: string }>;

    if (rows.length > 0) {
      const payloads = new Array<string>(rows.length);
      session.messages = rows.map((r, i) => {
        payloads[i] = r.payload;
        return JSON.parse(r.payload);
      });
      this.setPrefixCache(session.userId, session.sessionId, {
        count: rows.length,
        fingerprint: computeFastPrefixFingerprint(payloads, rows.length),
        lastId: rows[rows.length - 1].id ?? "",
      });
    } else {
      session.messages = [];
      this.deletePrefixCache(session.userId, session.sessionId);
    }
    return session;
  }

  /**
   * Synchronizes normalized `ai_session_messages` rows inside an active transaction.
   * Uses an in-process prefix fingerprint fast path + single boundary row check to avoid
   * full table scans on steady-state appends, while still detecting in-place middle edits.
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
      this.deletePrefixCache(userId, sessionId);
      return;
    }

    let startSeq = 0;
    let canAppend = false;
    const serialized = new Array<string>(messages.length);
    for (let i = 0; i < messages.length; i++) {
      serialized[i] = JSON.stringify(messages[i]);
    }

    if (existingCount === 0) {
      canAppend = true;
      startSeq = 0;
    } else if (messages.length >= existingCount && maxSeq === existingCount - 1) {
      // Fast path: match bounded prefix fingerprint + single PK lookup on the last existing row
      const cached = this.prefixCache.get(this.prefixCacheKey(userId, sessionId));
      const prefixFp = computeFastPrefixFingerprint(serialized, existingCount);
      if (cached && cached.count === existingCount && cached.fingerprint === prefixFp) {
        const lastRow = this.getStatement(`
          SELECT id FROM ai_session_messages
          WHERE user_id = ? AND session_id = ? AND seq = ?
        `).get(userId, sessionId, existingCount - 1) as { id: string } | undefined;
        if (lastRow && (lastRow.id ?? "") === (messages[existingCount - 1]?.id ?? "")) {
          canAppend = true;
          startSeq = existingCount;
        }
      }

      // Cold/mismatch fallback: verify existing rows verbatim to catch in-place middle mutations
      if (!canAppend) {
        const existingRows = this.getStatement(`
          SELECT seq, id, payload FROM ai_session_messages
          WHERE user_id = ? AND session_id = ?
          ORDER BY seq ASC
        `).all(userId, sessionId) as Array<{ seq: number; id: string; payload: string }>;

        let prefixMatches = existingRows.length === existingCount;
        if (prefixMatches) {
          for (let i = 0; i < existingCount; i++) {
            const row = existingRows[i];
            const msgId = messages[i]?.id ?? "";
            if (row.seq !== i || row.id !== msgId || row.payload !== serialized[i]) {
              prefixMatches = false;
              break;
            }
          }
        }

        if (prefixMatches) {
          canAppend = true;
          startSeq = existingCount;
        }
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
        serialized[seq],
        typeof msg.createdAt === "number" ? msg.createdAt : Date.now()
      );
    }

    this.setPrefixCache(userId, sessionId, {
      count: messages.length,
      fingerprint: computeFastPrefixFingerprint(serialized, messages.length),
      lastId: messages[messages.length - 1]?.id ?? "",
    });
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
        const nextUpdatedAt = Math.max(Date.now(), lastCreatedAt);
        this.getStatement(`
          UPDATE ai_sessions
          SET data = json_set(data, '$.updatedAt', ?), updated_at = ?
          WHERE user_id = ? AND session_id = ?
        `).run(nextUpdatedAt, nextUpdatedAt, userId, sessionId);
        this.deletePrefixCache(userId, sessionId);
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
    const ver = typeof session.version === "number" && Number.isFinite(session.version) ? Math.floor(session.version) : 0;
    const stmt = this.getStatement(`
      INSERT INTO ai_sessions (user_id, session_id, data, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, session_id) DO UPDATE SET
        data = excluded.data,
        version = excluded.version,
        updated_at = excluded.updated_at
    `);

    try {
      this.runInTransaction(() => {
        stmt.run(
          session.userId,
          session.sessionId,
          json,
          ver,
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
   * Atomically save `session` only if the stored `version` column matches `expectedVersion ?? 0`.
   */
  async compareAndSwapSession(session: SessionData, expectedVersion?: number): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    const expected = expectedVersion ?? 0;
    const nextVer =
      typeof session.version === "number" && Number.isFinite(session.version)
        ? Math.floor(session.version)
        : 0;
    const json = this.serializeEnvelope(session);

    try {
      this.runInTransaction(() => {
        let info: { changes?: number };
        if (expected === 0) {
          const insertStmt = this.getStatement(`
            INSERT INTO ai_sessions (user_id, session_id, data, version, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, session_id) DO UPDATE SET
              data = excluded.data,
              version = excluded.version,
              updated_at = excluded.updated_at
            WHERE ai_sessions.version = 0
          `);
          info = insertStmt.run(
            session.userId,
            session.sessionId,
            json,
            nextVer,
            session.createdAt,
            session.updatedAt
          ) as { changes?: number };
        } else {
          const updateStmt = this.getStatement(`
            UPDATE ai_sessions
            SET data = ?, version = ?, updated_at = ?
            WHERE user_id = ? AND session_id = ? AND version = ?
          `);
          info = updateStmt.run(
            json,
            nextVer,
            session.updatedAt,
            session.userId,
            session.sessionId,
            expected
          ) as { changes?: number };
        }

        if ((info?.changes ?? 0) === 0) {
          const cur = this.getStatement(
            `SELECT version AS ver FROM ai_sessions WHERE user_id = ? AND session_id = ?`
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
      SELECT data, version FROM ai_sessions WHERE user_id = ? AND session_id = ?
    `);

    try {
      const row = stmt.get(userId, sessionId) as { data: string; version: number } | undefined;
      if (!row || !row.data) {
        return null;
      }
      return this.hydrateSession(row.data, Number(row.version ?? 0));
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
    const ver = typeof session.version === "number" && Number.isFinite(session.version) ? Math.floor(session.version) : 0;
    const checkStmt = this.getStatement(`
      SELECT 1 FROM ai_sessions WHERE user_id = ? AND session_id = ?
    `);
    const updateStmt = this.getStatement(`
      UPDATE ai_sessions
      SET data = ?, version = ?, updated_at = ?
      WHERE user_id = ? AND session_id = ?
    `);

    try {
      this.runInTransaction(() => {
        const exists = checkStmt.get(session.userId, session.sessionId);
        if (!exists) {
          throw new SessionNotFoundError(session.userId, session.sessionId);
        }
        updateStmt.run(json, ver, session.updatedAt, session.userId, session.sessionId);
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
   * Delete a session by userId and sessionId (messages cascade automatically via FK).
   */
  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }

    const delSessionStmt = this.getStatement(`
      DELETE FROM ai_sessions WHERE user_id = ? AND session_id = ?
    `);

    try {
      return this.runInTransaction(() => {
        const info = delSessionStmt.run(userId, sessionId);
        this.deletePrefixCache(userId, sessionId);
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
    const params: unknown[] = [userId];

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
      if (rows.length === 0) {
        return [];
      }
      const sessions = rows.map((r) => JSON.parse(r.data) as SessionData);
      const sessionIds = sessions.map((s) => s.sessionId);
      const messagesBySession = new Map<string, any[]>();
      const BATCH_SIZE = 500;
      for (let i = 0; i < sessionIds.length; i += BATCH_SIZE) {
        const batch = sessionIds.slice(i, i + BATCH_SIZE);
        const placeholders = batch.map(() => "?").join(", ");
        const msgRows = this.db
          .prepare(
            `SELECT session_id, payload FROM ai_session_messages
             WHERE user_id = ? AND session_id IN (${placeholders})
             ORDER BY session_id ASC, seq ASC`
          )
          .all(userId, ...batch) as Array<{ session_id: string; payload: string }>;
        for (const mr of msgRows) {
          let list = messagesBySession.get(mr.session_id);
          if (!list) {
            list = [];
            messagesBySession.set(mr.session_id, list);
          }
          list.push(JSON.parse(mr.payload));
        }
      }
      for (const s of sessions) {
        s.messages = messagesBySession.get(s.sessionId) ?? [];
      }
      return sessions;
    } catch (err: unknown) {
      throw new StorageError(`Failed to list sessions for user ${userId} from SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Lightweight session listing returning envelopes + message counts without hydrating full message bodies.
   */
  async listSessionSummaries(
    userId: string,
    options?: ListSessionSummariesOptions
  ): Promise<SessionSummaryData[]> {
    if (!userId) return [];

    const where: string[] = ["s.user_id = ?"];
    const params: unknown[] = [userId];

    if (options?.after !== undefined) {
      where.push("s.updated_at >= ?");
      params.push(options.after);
    }
    if (options?.before !== undefined) {
      where.push("s.updated_at <= ?");
      params.push(options.before);
    }
    if (options?.excludeEmpty) {
      where.push(
        `EXISTS (SELECT 1 FROM ai_session_messages m WHERE m.user_id = s.user_id AND m.session_id = s.session_id AND m.role IN ('user', 'assistant'))`
      );
    }

    const sortCol = options?.sortBy === "createdAt" ? "s.created_at" : "s.updated_at";
    const sortDir = options?.sortOrder === "asc" ? "ASC" : "DESC";

    let sql = `
      SELECT
        s.user_id,
        s.session_id,
        s.data,
        s.created_at,
        s.updated_at,
        (SELECT COUNT(*) FROM ai_session_messages m WHERE m.user_id = s.user_id AND m.session_id = s.session_id) AS msg_cnt,
        (SELECT COUNT(*) FROM ai_session_messages m WHERE m.user_id = s.user_id AND m.session_id = s.session_id AND m.role IN ('user', 'assistant')) AS vis_cnt
      FROM ai_sessions s
      WHERE ${where.join(" AND ")}
      ORDER BY ${sortCol} ${sortDir}
    `;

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

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<{
        user_id: string;
        session_id: string;
        data: string;
        created_at: number;
        updated_at: number;
        msg_cnt: number;
        vis_cnt: number;
      }>;
      return rows.map((row) => {
        const parsed = JSON.parse(row.data) as SessionData;
        return {
          userId: row.user_id,
          sessionId: row.session_id,
          summary: parsed.summary,
          metadata: parsed.metadata,
          messageCount: Number(row.msg_cnt ?? 0),
          visibleMessageCount: Number(row.vis_cnt ?? 0),
          createdAt: Number(row.created_at),
          updatedAt: Number(row.updated_at),
        };
      });
    } catch (err: unknown) {
      throw new StorageError(`Failed to list session summaries for user ${userId} from SQLite`, {
        cause: err,
      });
    }
  }

  /**
   * Deletes sessions whose `updated_at` is older than `cutoffMs` (epoch ms).
   * Associated message rows cascade automatically via foreign key constraint.
   */
  async pruneInactiveSessions(cutoffMs: number): Promise<number> {
    return this.runInTransaction(() => {
      const info = this.getStatement(
        `DELETE FROM ai_sessions WHERE updated_at < ?`
      ).run(cutoffMs) as { changes?: number };
      const removed = Number(info.changes ?? 0);
      if (removed > 0) {
        this.prefixCache.clear();
      }
      return removed;
    });
  }

  /**
   * Returns basic session/message counts and on-disk database/WAL sizes.
   */
  getStorageStats(): SQLiteStorageStats {
    const sessionCount = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_sessions`).get() as { cnt: number })?.cnt ?? 0
    );
    const messageCount = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_session_messages`).get() as { cnt: number })?.cnt ?? 0
    );
    return {
      sessionCount,
      messageCount,
      ...getSQLiteFileStats(this.dbPath),
    };
  }

  /**
   * Runs a WAL checkpoint to flush committed frames into the main DB file.
   */
  checkpoint(mode: SQLiteCheckpointMode = "PASSIVE"): void {
    checkpointSQLite(this.db, mode);
  }

  /**
   * Runs `PRAGMA optimize;` to refresh query planner statistics.
   */
  optimize(): void {
    optimizeSQLite(this.db);
  }

  /**
   * Reclaims unused pages after bulk deletions.
   */
  vacuum(): void {
    vacuumSQLite(this.db);
  }

  /**
   * Clear all sessions from SQLite storage.
   */
  async clear(): Promise<void> {
    this.runInTransaction(() => {
      this.db.exec("DELETE FROM ai_sessions;");
    });
    this.prefixCache.clear();
  }

  /**
   * Close the database connection.
   */
  close(): void {
    this.prefixCache.clear();
    this.stmtCache.clear();
    this.db.close();
  }
}
