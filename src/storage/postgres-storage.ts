import type { IStorage, ListSessionsOptions } from "./storage.js";
import type { SessionData } from "../types/session.js";
import { ConflictError, InvalidRequestError, SessionNotFoundError } from "../types/errors.js";

/**
 * Minimal duck-typed PostgreSQL query executor compatible with `pg.Pool` and `pg.Client`.
 */
export interface PgLikeClient {
  query<R = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
  release?(): void;
}

export interface PgLikePool extends PgLikeClient {
  connect?(): Promise<PgLikeClient>;
}

export interface PostgresStorageOptions {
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
    throw new InvalidRequestError(`Invalid PostgreSQL messages table name "${name}"`);
  }
  return name;
}

/**
 * Zero-dependency PostgreSQL storage adapter implementing `IStorage` with full schema parity
 * to `SQLiteStorage` v3: dedicated `version BIGINT` column for optimistic CAS, normalized
 * append-only `JSONB` message rows with cascading FK, optional transactional `connect()`,
 * and batched `listSessions()` loading (`ANY($2)`).
 */
export class PostgresStorage implements IStorage {
  private readonly pool: PgLikePool;
  private readonly tableName: string;
  private readonly messagesTableName: string;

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
    this.messagesTableName = resolveMessagesTable(tableName, options.messagesTableName);
  }

  private parseRowData<T = SessionData>(raw: unknown): T {
    return typeof raw === "string" ? (JSON.parse(raw) as T) : (raw as T);
  }

  private serializeEnvelope(session: SessionData): string {
    return JSON.stringify({ ...session, messages: [] });
  }

  private toVersion(session: SessionData): number {
    return typeof session.version === "number" && Number.isFinite(session.version)
      ? Math.floor(session.version)
      : 0;
  }

  private async withTransaction<T>(fn: (client: PgLikeClient) => Promise<T>): Promise<T> {
    if (typeof this.pool.connect !== "function") {
      return fn(this.pool);
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release?.();
    }
  }

  /**
   * Creates the sessions table, normalized message rows table, and indexes.
   */
  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data JSONB NOT NULL,
        version BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, session_id)
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_updated
        ON ${this.tableName}(user_id, updated_at DESC);
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_${this.tableName}_user_created
        ON ${this.tableName}(user_id, created_at DESC);
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.messagesTableName} (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        role TEXT NOT NULL,
        payload JSONB NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, session_id, seq),
        FOREIGN KEY (user_id, session_id) REFERENCES ${this.tableName}(user_id, session_id) ON DELETE CASCADE
      );
    `);
  }

  private async syncMessages(
    client: PgLikeClient,
    userId: string,
    sessionId: string,
    messages: SessionData["messages"]
  ): Promise<void> {
    if (!messages || messages.length === 0) {
      await client.query(
        `DELETE FROM ${this.messagesTableName} WHERE user_id = $1 AND session_id = $2`,
        [userId, sessionId]
      );
      return;
    }

    const existing = await client.query<{ seq: number; id: string; payload: unknown }>(
      `SELECT seq, id, payload FROM ${this.messagesTableName}
       WHERE user_id = $1 AND session_id = $2
       ORDER BY seq ASC`,
      [userId, sessionId]
    );

    const serialized = messages.map((m) => JSON.stringify(m));
    let startSeq = 0;
    let canAppend = false;

    if (existing.rows.length === 0) {
      canAppend = true;
      startSeq = 0;
    } else if (messages.length >= existing.rows.length) {
      let prefixMatches = true;
      for (let i = 0; i < existing.rows.length; i++) {
        const row = existing.rows[i];
        const rowJson =
          typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload);
        if (
          Number(row.seq) !== i ||
          (row.id ?? "") !== (messages[i]?.id ?? "") ||
          rowJson !== serialized[i]
        ) {
          prefixMatches = false;
          break;
        }
      }
      if (prefixMatches) {
        canAppend = true;
        startSeq = existing.rows.length;
      }
    }

    if (!canAppend) {
      await client.query(
        `DELETE FROM ${this.messagesTableName} WHERE user_id = $1 AND session_id = $2`,
        [userId, sessionId]
      );
      startSeq = 0;
    }

    if (startSeq < messages.length) {
      const cols: string[] = [];
      const vals: unknown[] = [];
      for (let seq = startSeq; seq < messages.length; seq++) {
        const msg = messages[seq];
        const base = vals.length;
        cols.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, $${base + 7})`
        );
        vals.push(
          userId,
          sessionId,
          seq,
          msg.id ?? "",
          msg.role ?? "user",
          serialized[seq],
          typeof msg.createdAt === "number" ? msg.createdAt : Date.now()
        );
      }
      await client.query(
        `INSERT INTO ${this.messagesTableName} (user_id, session_id, seq, id, role, payload, created_at)
         VALUES ${cols.join(", ")}`,
        vals
      );
    }
  }

  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    await this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO ${this.tableName} (user_id, session_id, data, version, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6)
         ON CONFLICT (user_id, session_id) DO UPDATE SET
           data = EXCLUDED.data,
           version = EXCLUDED.version,
           updated_at = EXCLUDED.updated_at`,
        [
          session.userId,
          session.sessionId,
          this.serializeEnvelope(session),
          this.toVersion(session),
          session.createdAt,
          session.updatedAt,
        ]
      );
      await this.syncMessages(client, session.userId, session.sessionId, session.messages);
    });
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

    await this.withTransaction(async (client) => {
      const res =
        expected === 0
          ? await client.query(
              `INSERT INTO ${this.tableName} (user_id, session_id, data, version, created_at, updated_at)
               VALUES ($1, $2, $3::jsonb, $4, $5, $6)
               ON CONFLICT (user_id, session_id) DO UPDATE SET
                 data = EXCLUDED.data,
                 version = EXCLUDED.version,
                 updated_at = EXCLUDED.updated_at
               WHERE ${this.tableName}.version = 0`,
              [
                session.userId,
                session.sessionId,
                envelopeJson,
                nextVer,
                session.createdAt,
                session.updatedAt,
              ]
            )
          : await client.query(
              `UPDATE ${this.tableName}
               SET data = $1::jsonb, version = $2, updated_at = $3
               WHERE user_id = $4 AND session_id = $5 AND version = $6`,
              [
                envelopeJson,
                nextVer,
                session.updatedAt,
                session.userId,
                session.sessionId,
                expected,
              ]
            );
      if ((res.rowCount ?? 0) === 0) {
        const cur = await client.query<{ ver?: number | string }>(
          `SELECT version AS ver FROM ${this.tableName} WHERE user_id = $1 AND session_id = $2`,
          [session.userId, session.sessionId]
        );
        const rawVer = cur.rows[0]?.ver;
        const actualVersion = rawVer !== undefined ? Number(rawVer) : undefined;
        throw new ConflictError(session.userId, session.sessionId, {
          expectedVersion: expected,
          actualVersion: Number.isFinite(actualVersion) ? actualVersion : undefined,
        });
      }
      await this.syncMessages(client, session.userId, session.sessionId, session.messages);
    });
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

    await this.withTransaction(async (client) => {
      const exists = await client.query(
        `SELECT 1 FROM ${this.tableName} WHERE user_id = $1 AND session_id = $2`,
        [userId, sessionId]
      );
      if ((exists.rowCount ?? exists.rows.length) === 0) {
        throw new SessionNotFoundError(userId, sessionId);
      }

      const stats = await client.query<{ max_seq: number | string }>(
        `SELECT COALESCE(MAX(seq), -1) AS max_seq FROM ${this.messagesTableName}
         WHERE user_id = $1 AND session_id = $2`,
        [userId, sessionId]
      );
      let seq = Number(stats.rows[0]?.max_seq ?? -1) + 1;
      let lastTs = Date.now();
      const cols: string[] = [];
      const vals: unknown[] = [];
      for (const msg of messages) {
        const ts = typeof msg.createdAt === "number" ? msg.createdAt : Date.now();
        const base = vals.length;
        cols.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, $${base + 7})`
        );
        vals.push(userId, sessionId, seq++, msg.id ?? "", msg.role ?? "user", JSON.stringify(msg), ts);
        lastTs = ts;
      }
      await client.query(
        `INSERT INTO ${this.messagesTableName} (user_id, session_id, seq, id, role, payload, created_at)
         VALUES ${cols.join(", ")}`,
        vals
      );
      const nextUpdatedAt = Math.max(Date.now(), lastTs);
      await client.query(
        `UPDATE ${this.tableName}
         SET data = jsonb_set(data, '{updatedAt}', to_jsonb($1::bigint)), updated_at = $1
         WHERE user_id = $2 AND session_id = $3`,
        [nextUpdatedAt, userId, sessionId]
      );
    });
  }

  /**
   * Returns the number of normalized message rows stored for a session.
   */
  async getMessageRowCount(userId: string, sessionId: string): Promise<number> {
    const res = await this.pool.query<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this.messagesTableName} WHERE user_id = $1 AND session_id = $2`,
      [userId, sessionId]
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }
    const res = await this.pool.query<{ data: unknown; version?: number | string }>(
      `SELECT data, version FROM ${this.tableName} WHERE user_id = $1 AND session_id = $2`,
      [userId, sessionId]
    );
    const row = res.rows[0];
    if (!row || row.data == null) {
      return null;
    }
    const session = this.parseRowData(row.data);
    if (row.version !== undefined) {
      session.version = Number(row.version);
    }
    const msgRes = await this.pool.query<{ payload: unknown }>(
      `SELECT payload FROM ${this.messagesTableName}
       WHERE user_id = $1 AND session_id = $2
       ORDER BY seq ASC`,
      [userId, sessionId]
    );
    session.messages = msgRes.rows.map((r) => this.parseRowData(r.payload));
    return session;
  }

  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    await this.withTransaction(async (client) => {
      const res = await client.query(
        `UPDATE ${this.tableName}
         SET data = $1::jsonb, version = $2, updated_at = $3
         WHERE user_id = $4 AND session_id = $5`,
        [
          this.serializeEnvelope(session),
          this.toVersion(session),
          session.updatedAt,
          session.userId,
          session.sessionId,
        ]
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new SessionNotFoundError(session.userId, session.sessionId);
      }
      await this.syncMessages(client, session.userId, session.sessionId, session.messages);
    });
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

  /**
   * Deletes sessions older than `cutoffMs` (epoch ms). Message rows cascade via FK.
   */
  async pruneInactiveSessions(cutoffMs: number): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM ${this.tableName} WHERE updated_at < $1`,
      [cutoffMs]
    );
    return Number(res.rowCount ?? 0);
  }

  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    if (!userId) {
      return [];
    }

    const params: unknown[] = [userId];
    let sql = `SELECT data, version FROM ${this.tableName} WHERE user_id = $1`;

    if (options?.search) {
      const escaped = options.search.replace(/[%_\\]/g, "\\$&");
      params.push(`%${escaped}%`);
      sql += ` AND (
        session_id ILIKE $${params.length} ESCAPE '\\'
        OR data::text ILIKE $${params.length} ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM ${this.messagesTableName} m
          WHERE m.user_id = ${this.tableName}.user_id
            AND m.session_id = ${this.tableName}.session_id
            AND m.payload::text ILIKE $${params.length} ESCAPE '\\'
        )
      )`;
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

    const res = await this.pool.query<{ data: unknown; version?: number | string }>(sql, params);
    if (res.rows.length === 0) return [];
    const sessions = res.rows.map((r) => {
      const s = this.parseRowData(r.data);
      if (r.version !== undefined) s.version = Number(r.version);
      return s;
    });

    const sessionIds = sessions.map((s) => s.sessionId);
    const msgRes = await this.pool.query<{ session_id: string; payload: unknown }>(
      `SELECT session_id, payload FROM ${this.messagesTableName}
       WHERE user_id = $1 AND session_id = ANY($2::text[])
       ORDER BY session_id ASC, seq ASC`,
      [userId, sessionIds]
    );
    const msgMap = new Map<string, SessionData["messages"]>();
    for (const mr of msgRes.rows) {
      let arr = msgMap.get(mr.session_id);
      if (!arr) {
        arr = [];
        msgMap.set(mr.session_id, arr);
      }
      arr.push(this.parseRowData(mr.payload));
    }
    for (const s of sessions) {
      s.messages = msgMap.get(s.sessionId) ?? [];
    }
    return sessions;
  }
}
