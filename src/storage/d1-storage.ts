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
  batch?<T = unknown>(
    statements: D1LikePreparedStatement[]
  ): Promise<Array<{ results?: T[]; success?: boolean; meta?: { changes?: number } }>>;
  exec?(query: string): Promise<unknown>;
}

export interface D1StorageOptions {
  /** SQL table name for sessions. Defaults to `"ai_sessions"`. */
  tableName?: string;
  /** SQL table name for normalized message rows. Defaults to `"ai_session_messages"` (or `${tableName}_messages`). */
  messagesTableName?: string;
}

const VALID_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function resolveMessagesTable(tableName: string, override?: string): string {
  const name =
    override ?? (tableName === "ai_sessions" ? "ai_session_messages" : `${tableName}_messages`);
  if (!VALID_TABLE_NAME_RE.test(name)) {
    throw new InvalidRequestError(`Invalid D1 messages table name "${name}"`);
  }
  return name;
}

/**
 * Zero-dependency Cloudflare D1 storage adapter implementing `IStorage` with full schema parity
 * to `SQLiteStorage` v3: dedicated `version` column for optimistic CAS, normalized append-only
 * message rows with cascading FK, and batched `listSessions()` loading.
 *
 * Ideal for Cloudflare Workers alongside `ai-session/core`.
 */
export class D1Storage implements IStorage {
  private readonly db: D1LikeDatabase;
  private readonly tableName: string;
  private readonly messagesTableName: string;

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
    this.messagesTableName = resolveMessagesTable(tableName, options.messagesTableName);
  }

  private serializeEnvelope(session: SessionData): string {
    return JSON.stringify({ ...session, messages: [] });
  }

  private toVersion(session: SessionData): number {
    return typeof session.version === "number" && Number.isFinite(session.version)
      ? Math.floor(session.version)
      : 0;
  }

  private async runStatements(statements: D1LikePreparedStatement[]): Promise<void> {
    if (statements.length === 0) return;
    if (typeof this.db.batch === "function") {
      await this.db.batch(statements);
      return;
    }
    for (const stmt of statements) {
      await stmt.run();
    }
  }

  /**
   * Creates the sessions envelope table, normalized message rows table, and indexes.
   */
  async init(): Promise<void> {
    const ddlStatements = [
      `CREATE TABLE IF NOT EXISTS ${this.tableName} (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_updated
        ON ${this.tableName}(user_id, updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_created
        ON ${this.tableName}(user_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS ${this.messagesTableName} (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        role TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id, seq),
        FOREIGN KEY (user_id, session_id) REFERENCES ${this.tableName}(user_id, session_id) ON DELETE CASCADE
      )`,
    ];

    if (typeof this.db.exec === "function") {
      await this.db.exec(ddlStatements.join(";\n") + ";");
    } else {
      for (const sql of ddlStatements) {
        await this.db.prepare(sql).run();
      }
    }
  }

  private async buildSyncMessageStatements(
    userId: string,
    sessionId: string,
    messages: SessionData["messages"]
  ): Promise<D1LikePreparedStatement[]> {
    if (!messages || messages.length === 0) {
      return [
        this.db
          .prepare(`DELETE FROM ${this.messagesTableName} WHERE user_id = ? AND session_id = ?`)
          .bind(userId, sessionId),
      ];
    }

    const { results: existingRows } = await this.db
      .prepare(
        `SELECT seq, id, payload FROM ${this.messagesTableName}
         WHERE user_id = ? AND session_id = ?
         ORDER BY seq ASC`
      )
      .bind(userId, sessionId)
      .all<{ seq: number; id: string; payload: string }>();

    const serialized = messages.map((m) => JSON.stringify(m));
    let startSeq = 0;
    let canAppend = false;

    if (existingRows.length === 0) {
      canAppend = true;
      startSeq = 0;
    } else if (messages.length >= existingRows.length) {
      let prefixMatches = true;
      for (let i = 0; i < existingRows.length; i++) {
        const row = existingRows[i];
        if (
          Number(row.seq) !== i ||
          (row.id ?? "") !== (messages[i]?.id ?? "") ||
          row.payload !== serialized[i]
        ) {
          prefixMatches = false;
          break;
        }
      }
      if (prefixMatches) {
        canAppend = true;
        startSeq = existingRows.length;
      }
    }

    const stmts: D1LikePreparedStatement[] = [];
    if (!canAppend) {
      stmts.push(
        this.db
          .prepare(`DELETE FROM ${this.messagesTableName} WHERE user_id = ? AND session_id = ?`)
          .bind(userId, sessionId)
      );
      startSeq = 0;
    }

    for (let seq = startSeq; seq < messages.length; seq++) {
      const msg = messages[seq];
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO ${this.messagesTableName} (user_id, session_id, seq, id, role, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            userId,
            sessionId,
            seq,
            msg.id ?? "",
            msg.role ?? "user",
            serialized[seq],
            typeof msg.createdAt === "number" ? msg.createdAt : Date.now()
          )
      );
    }

    return stmts;
  }

  private async hydrateSession(rawData: string, version?: number): Promise<SessionData> {
    const session = JSON.parse(rawData) as SessionData;
    if (typeof version === "number") {
      session.version = version;
    }
    const { results } = await this.db
      .prepare(
        `SELECT payload FROM ${this.messagesTableName}
         WHERE user_id = ? AND session_id = ?
         ORDER BY seq ASC`
      )
      .bind(session.userId, session.sessionId)
      .all<{ payload: string }>();
    session.messages = results.map((r) => JSON.parse(r.payload));
    return session;
  }

  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const envelopeStmt = this.db
      .prepare(
        `INSERT INTO ${this.tableName} (user_id, session_id, data, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, session_id) DO UPDATE SET
           data = excluded.data,
           version = excluded.version,
           updated_at = excluded.updated_at`
      )
      .bind(
        session.userId,
        session.sessionId,
        this.serializeEnvelope(session),
        this.toVersion(session),
        session.createdAt,
        session.updatedAt
      );
    const msgStmts = await this.buildSyncMessageStatements(
      session.userId,
      session.sessionId,
      session.messages
    );
    await this.runStatements([envelopeStmt, ...msgStmts]);
  }

  /**
   * Atomically save `session` only if the stored `version` column matches `expectedVersion ?? 0`.
   */
  async compareAndSwapSession(session: SessionData, expectedVersion?: number): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const expected = expectedVersion ?? 0;
    const nextVer = this.toVersion(session);
    const envelopeJson = this.serializeEnvelope(session);

    const res =
      expected === 0
        ? await this.db
            .prepare(
              `INSERT INTO ${this.tableName} (user_id, session_id, data, version, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, session_id) DO UPDATE SET
                 data = excluded.data,
                 version = excluded.version,
                 updated_at = excluded.updated_at
               WHERE ${this.tableName}.version = 0`
            )
            .bind(
              session.userId,
              session.sessionId,
              envelopeJson,
              nextVer,
              session.createdAt,
              session.updatedAt
            )
            .run()
        : await this.db
            .prepare(
              `UPDATE ${this.tableName}
               SET data = ?, version = ?, updated_at = ?
               WHERE user_id = ? AND session_id = ? AND version = ?`
            )
            .bind(envelopeJson, nextVer, session.updatedAt, session.userId, session.sessionId, expected)
            .run();

    if ((res.meta?.changes ?? 0) === 0) {
      const cur = await this.db
        .prepare(
          `SELECT version AS ver FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`
        )
        .bind(session.userId, session.sessionId)
        .first<{ ver?: number }>();
      throw new ConflictError(session.userId, session.sessionId, {
        expectedVersion: expected,
        actualVersion: typeof cur?.ver === "number" ? cur.ver : undefined,
      });
    }

    const msgStmts = await this.buildSyncMessageStatements(
      session.userId,
      session.sessionId,
      session.messages
    );
    await this.runStatements(msgStmts);
  }

  /**
   * Appends one or more messages directly to the normalized messages table in O(delta) time.
   */
  async appendMessages(
    userId: string,
    sessionId: string,
    messages: SessionData["messages"]
  ): Promise<void> {
    if (!userId || !sessionId) {
      throw new InvalidRequestError("appendMessages requires valid userId and sessionId");
    }
    if (!messages || messages.length === 0) return;

    const existing = await this.db
      .prepare(`SELECT data FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId)
      .first<{ data: string }>();
    if (!existing) {
      throw new SessionNotFoundError(userId, sessionId);
    }

    const stats = await this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), -1) AS max_seq FROM ${this.messagesTableName}
         WHERE user_id = ? AND session_id = ?`
      )
      .bind(userId, sessionId)
      .first<{ max_seq: number }>();
    let seq = Number(stats?.max_seq ?? -1) + 1;

    const stmts: D1LikePreparedStatement[] = [];
    let lastTs = Date.now();
    for (const msg of messages) {
      const ts = typeof msg.createdAt === "number" ? msg.createdAt : Date.now();
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO ${this.messagesTableName} (user_id, session_id, seq, id, role, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(userId, sessionId, seq++, msg.id ?? "", msg.role ?? "user", JSON.stringify(msg), ts)
      );
      lastTs = ts;
    }
    const nextUpdatedAt = Math.max(Date.now(), lastTs);
    stmts.push(
      this.db
        .prepare(
          `UPDATE ${this.tableName}
           SET data = json_set(data, '$.updatedAt', ?), updated_at = ?
           WHERE user_id = ? AND session_id = ?`
        )
        .bind(nextUpdatedAt, nextUpdatedAt, userId, sessionId)
    );
    await this.runStatements(stmts);
  }

  /**
   * Returns the number of normalized message rows stored for a session.
   */
  async getMessageRowCount(userId: string, sessionId: string): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ${this.messagesTableName}
         WHERE user_id = ? AND session_id = ?`
      )
      .bind(userId, sessionId)
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }

  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }
    const row = await this.db
      .prepare(
        `SELECT data, version FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`
      )
      .bind(userId, sessionId)
      .first<{ data: string; version?: number }>();
    if (!row?.data) {
      return null;
    }
    return this.hydrateSession(row.data, typeof row.version === "number" ? row.version : undefined);
  }

  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const res = await this.db
      .prepare(
        `UPDATE ${this.tableName}
         SET data = ?, version = ?, updated_at = ?
         WHERE user_id = ? AND session_id = ?`
      )
      .bind(
        this.serializeEnvelope(session),
        this.toVersion(session),
        session.updatedAt,
        session.userId,
        session.sessionId
      )
      .run();
    if ((res.meta?.changes ?? 0) === 0) {
      throw new SessionNotFoundError(session.userId, session.sessionId);
    }
    const msgStmts = await this.buildSyncMessageStatements(
      session.userId,
      session.sessionId,
      session.messages
    );
    await this.runStatements(msgStmts);
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }
    const delMsgs = this.db
      .prepare(`DELETE FROM ${this.messagesTableName} WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId);
    await delMsgs.run();
    const res = await this.db
      .prepare(`DELETE FROM ${this.tableName} WHERE user_id = ? AND session_id = ?`)
      .bind(userId, sessionId)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  /**
   * Deletes sessions older than `cutoffMs` (epoch ms).
   */
  async pruneInactiveSessions(cutoffMs: number): Promise<number> {
    const res = await this.db
      .prepare(`DELETE FROM ${this.tableName} WHERE updated_at < ?`)
      .bind(cutoffMs)
      .run();
    return Number(res.meta?.changes ?? 0);
  }

  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    if (!userId) {
      return [];
    }

    let sql = `SELECT data, version FROM ${this.tableName} WHERE user_id = ?`;
    const params: unknown[] = [userId];

    if (options?.search) {
      const escaped = options.search.replace(/[%_\\]/g, "\\$&");
      const pattern = `%${escaped}%`;
      sql += ` AND (
        session_id LIKE ? ESCAPE '\\'
        OR data LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM ${this.messagesTableName} m
          WHERE m.user_id = ${this.tableName}.user_id
            AND m.session_id = ${this.tableName}.session_id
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

    const { results } = await this.db
      .prepare(sql)
      .bind(...params)
      .all<{ data: string; version?: number }>();

    if (results.length === 0) return [];
    const sessions = results.map((r) => {
      const s = JSON.parse(r.data) as SessionData;
      if (typeof r.version === "number") s.version = r.version;
      return s;
    });

    // Batch-load messages in chunks (avoids N+1 queries on D1)
    const msgMap = new Map<string, SessionData["messages"]>();
    const BATCH = 100;
    for (let i = 0; i < sessions.length; i += BATCH) {
      const slice = sessions.slice(i, i + BATCH).map((s) => s.sessionId);
      const placeholders = slice.map(() => "?").join(", ");
      const { results: msgRows } = await this.db
        .prepare(
          `SELECT session_id, payload FROM ${this.messagesTableName}
           WHERE user_id = ? AND session_id IN (${placeholders})
           ORDER BY session_id ASC, seq ASC`
        )
        .bind(userId, ...slice)
        .all<{ session_id: string; payload: string }>();
      for (const mr of msgRows) {
        let arr = msgMap.get(mr.session_id);
        if (!arr) {
          arr = [];
          msgMap.set(mr.session_id, arr);
        }
        arr.push(JSON.parse(mr.payload));
      }
    }
    for (const s of sessions) {
      s.messages = msgMap.get(s.sessionId) ?? [];
    }
    return sessions;
  }
}
