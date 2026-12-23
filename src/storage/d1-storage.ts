import type { IStorage, ListSessionsOptions } from "./storage.js";
import type { SessionData } from "../types/session.js";
import { ConflictError, InvalidRequestError, SessionNotFoundError } from "../types/errors.js";

/**
 * Minimal duck-typed Cloudflare D1 prepared statement interface.
 */
export interface D1LikePreparedStatement {
  bind(...values: unknown[]): D1LikePreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

/**
 * Minimal duck-typed Cloudflare D1 database binding interface.
 */
export interface D1LikeDatabase {
  prepare(query: string): D1LikePreparedStatement;
  exec?(query: string): Promise<unknown>;
}

export interface D1StorageOptions {
  /** SQL table name for sessions. Defaults to `"ai_sessions"`. */
  tableName?: string;
}

const VALID_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Zero-dependency Cloudflare D1 storage adapter implementing `IStorage`.
 * Ideal for Cloudflare Workers alongside `ai-session/core`.
 */
export class D1Storage implements IStorage {
  private readonly db: D1LikeDatabase;
  private readonly tableName: string;

  constructor(db: D1LikeDatabase, options: D1StorageOptions = {}) {
    if (!db) {
      throw new InvalidRequestError("D1Storage requires a Cloudflare D1 database binding");
    }
    const tableName = options.tableName ?? "ai_sessions";
    if (!VALID_TABLE_NAME_RE.test(tableName)) {
      throw new InvalidRequestError(`Invalid D1 table name "${tableName}"`);
    }
    this.db = db;
    this.tableName = tableName;
  }

  /**
   * Creates the sessions table and index if they do not exist.
   */
  async init(): Promise<void> {
    const ddl = `
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_updated
        ON ${this.tableName}(user_id, updated_at DESC);
    `;
    if (typeof this.db.exec === "function") {
      await this.db.exec(ddl);
    } else {
      await this.db
        .prepare(
          `CREATE TABLE IF NOT EXISTS ${this.tableName} (
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            data TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, session_id)
          )`
        )
        .run();
      await this.db
        .prepare(
          `CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_updated
            ON ${this.tableName}(user_id, updated_at DESC)`
        )
        .run();
    }
  }

  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    await this.db
      .prepare(
        `INSERT INTO ${this.tableName} (user_id, session_id, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, session_id) DO UPDATE SET
           data = excluded.data,
           updated_at = excluded.updated_at`
      )
      .bind(
        session.userId,
        session.sessionId,
        JSON.stringify(session),
        session.createdAt,
        session.updatedAt
      )
      .run();
  }

  /**
   * Atomically save `session` only if the stored JSON `$.version` matches `expectedVersion ?? 0`.
   */
  async compareAndSwapSession(session: SessionData, expectedVersion?: number): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const expected = expectedVersion ?? 0;
    const res =
      expected === 0
        ? await this.db
            .prepare(
              `INSERT INTO ${this.tableName} (user_id, session_id, data, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(user_id, session_id) DO UPDATE SET
                 data = excluded.data,
                 updated_at = excluded.updated_at
               WHERE COALESCE(json_extract(${this.tableName}.data, '$.version'), 0) = 0`
            )
            .bind(
              session.userId,
              session.sessionId,
              JSON.stringify(session),
              session.createdAt,
              session.updatedAt
            )
            .run()
        : await this.db
            .prepare(
              `UPDATE ${this.tableName}
               SET data = ?, updated_at = ?
               WHERE user_id = ? AND session_id = ?
                 AND COALESCE(json_extract(data, '$.version'), 0) = ?`
            )
            .bind(
              JSON.stringify(session),
              session.updatedAt,
              session.userId,
              session.sessionId,
              expected
            )
            .run();
    if ((res.meta?.changes ?? 0) === 0) {
      const cur = await this.db
        .prepare(
          `SELECT COALESCE(json_extract(data, '$.version'), 0) AS ver FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`
        )
        .bind(session.userId, session.sessionId)
        .first<{ ver?: number }>();
      throw new ConflictError(session.userId, session.sessionId, {
        expectedVersion: expected,
        actualVersion: typeof cur?.ver === "number" ? cur.ver : undefined,
      });
    }
  }

  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }
    const row = await this.db
      .prepare(`SELECT data FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId)
      .first<{ data: string }>();
    if (!row?.data) {
      return null;
    }
    return JSON.parse(row.data) as SessionData;
  }

  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const res = await this.db
      .prepare(
        `UPDATE ${this.tableName}
         SET data = ?, updated_at = ?
         WHERE user_id = ? AND session_id = ?`
      )
      .bind(JSON.stringify(session), session.updatedAt, session.userId, session.sessionId)
      .run();
    if ((res.meta?.changes ?? 0) === 0) {
      throw new SessionNotFoundError(session.userId, session.sessionId);
    }
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }
    const res = await this.db
      .prepare(`DELETE FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    if (!userId) {
      return [];
    }

    let sql = `SELECT data FROM ${this.tableName} WHERE user_id = ?`;
    const params: unknown[] = [userId];

    if (options?.search) {
      const escaped = options.search.replace(/[%_\\]/g, "\\$&");
      const pattern = `%${escaped}%`;
      sql += ` AND (session_id LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\')`;
      params.push(pattern, pattern);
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

    const { results } = await this.db
      .prepare(sql)
      .bind(...params)
      .all<{ data: string }>();

    return results.map((r) => JSON.parse(r.data) as SessionData);
  }
}
