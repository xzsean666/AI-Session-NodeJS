import type { IStorage, ListSessionsOptions } from "./storage.js";
import type { SessionData } from "../types/session.js";
import { ConflictError, InvalidRequestError, SessionNotFoundError } from "../types/errors.js";

/**
 * Minimal duck-typed PostgreSQL query executor compatible with `pg.Pool` and `pg.Client`.
 */
export interface PgLikePool {
  query<R = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
}

export interface PostgresStorageOptions {
  /** SQL table name for sessions. Defaults to `"ai_sessions"`. */
  tableName?: string;
}

const VALID_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Zero-dependency PostgreSQL storage adapter implementing `IStorage`.
 * Uses `JSONB` storage with fully parameterized queries (`$1`, `$2`, ...).
 */
export class PostgresStorage implements IStorage {
  private readonly pool: PgLikePool;
  private readonly tableName: string;

  constructor(pool: PgLikePool, options: PostgresStorageOptions = {}) {
    if (!pool) {
      throw new InvalidRequestError("PostgresStorage requires a PostgreSQL pool/client instance");
    }
    const tableName = options.tableName ?? "ai_sessions";
    if (!VALID_TABLE_NAME_RE.test(tableName)) {
      throw new InvalidRequestError(`Invalid PostgreSQL table name "${tableName}"`);
    }
    this.pool = pool;
    this.tableName = tableName;
  }

  /**
   * Creates the sessions table and index if they do not exist.
   */
  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data JSONB NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, session_id)
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_updated
        ON ${this.tableName}(user_id, updated_at DESC);
    `);
  }

  private parseRowData(raw: unknown): SessionData {
    return typeof raw === "string" ? (JSON.parse(raw) as SessionData) : (raw as SessionData);
  }

  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    await this.pool.query(
      `INSERT INTO ${this.tableName} (user_id, session_id, data, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (user_id, session_id) DO UPDATE SET
         data = EXCLUDED.data,
         updated_at = EXCLUDED.updated_at`,
      [
        session.userId,
        session.sessionId,
        JSON.stringify(session),
        session.createdAt,
        session.updatedAt,
      ]
    );
  }

  /**
   * Atomically save `session` only if the stored JSONB `version` matches `expectedVersion ?? 0`.
   */
  async compareAndSwapSession(session: SessionData, expectedVersion?: number): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const expected = expectedVersion ?? 0;
    const res =
      expected === 0
        ? await this.pool.query(
            `INSERT INTO ${this.tableName} (user_id, session_id, data, created_at, updated_at)
             VALUES ($1, $2, $3::jsonb, $4, $5)
             ON CONFLICT (user_id, session_id) DO UPDATE SET
               data = EXCLUDED.data,
               updated_at = EXCLUDED.updated_at
             WHERE COALESCE((${this.tableName}.data->>'version')::bigint, 0) = 0`,
            [
              session.userId,
              session.sessionId,
              JSON.stringify(session),
              session.createdAt,
              session.updatedAt,
            ]
          )
        : await this.pool.query(
            `UPDATE ${this.tableName}
             SET data = $1::jsonb, updated_at = $2
             WHERE user_id = $3 AND session_id = $4
               AND COALESCE((data->>'version')::bigint, 0) = $5`,
            [
              JSON.stringify(session),
              session.updatedAt,
              session.userId,
              session.sessionId,
              expected,
            ]
          );
    if ((res.rowCount ?? 0) === 0) {
      const cur = await this.pool.query<{ ver?: number | string }>(
        `SELECT COALESCE((data->>'version')::bigint, 0) AS ver FROM ${this.tableName} WHERE user_id = $1 AND session_id = $2`,
        [session.userId, session.sessionId]
      );
      const rawVer = cur.rows[0]?.ver;
      const actualVersion = rawVer !== undefined ? Number(rawVer) : undefined;
      throw new ConflictError(session.userId, session.sessionId, {
        expectedVersion: expected,
        actualVersion: Number.isFinite(actualVersion) ? actualVersion : undefined,
      });
    }
  }

  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }
    const res = await this.pool.query<{ data: unknown }>(
      `SELECT data FROM ${this.tableName} WHERE user_id = $1 AND session_id = $2`,
      [userId, sessionId]
    );
    const row = res.rows[0];
    if (!row || row.data == null) {
      return null;
    }
    return this.parseRowData(row.data);
  }

  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const res = await this.pool.query(
      `UPDATE ${this.tableName}
       SET data = $1::jsonb, updated_at = $2
       WHERE user_id = $3 AND session_id = $4`,
      [JSON.stringify(session), session.updatedAt, session.userId, session.sessionId]
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new SessionNotFoundError(session.userId, session.sessionId);
    }
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }
    const res = await this.pool.query(
      `DELETE FROM ${this.tableName} WHERE user_id = $1 AND session_id = $2`,
      [userId, sessionId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    if (!userId) {
      return [];
    }

    const params: unknown[] = [userId];
    let sql = `SELECT data FROM ${this.tableName} WHERE user_id = $1`;

    if (options?.search) {
      const escaped = options.search.replace(/[%_\\]/g, "\\$&");
      params.push(`%${escaped}%`);
      sql += ` AND (session_id ILIKE $${params.length} ESCAPE '\\' OR data::text ILIKE $${params.length} ESCAPE '\\')`;
    }

    const sortCol = options?.sortBy === "createdAt" ? "created_at" : "updated_at";
    const sortDir = options?.sortOrder === "asc" ? "ASC" : "DESC";
    sql += ` ORDER BY ${sortCol} ${sortDir}`;

    if (options?.limit !== undefined && options.limit >= 0) {
      params.push(options.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (options?.offset !== undefined && options.offset > 0) {
      params.push(options.offset);
      sql += ` OFFSET $${params.length}`;
    }

    const res = await this.pool.query<{ data: unknown }>(sql, params);
    return res.rows.map((r) => this.parseRowData(r.data));
  }
}
