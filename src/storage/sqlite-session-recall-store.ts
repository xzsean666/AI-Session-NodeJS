import type { SessionRecallEntry } from "../types/session-recall.js";
import { buildRecallFtsMatchQuery } from "../session/session-recall-utils.js";
import type {
  ISessionRecallStore,
  SessionRecallFtsHit,
  SessionRecallListFilter,
} from "./session-recall-store-interface.js";
import {
  applySQLitePragmas,
  MAX_CACHED_STATEMENTS,
  normalizeFtsTokenizer,
  openSQLiteDatabase,
  runInTransaction,
  StatementCache,
  type SQLiteFtsTokenizer,
} from "./sqlite-utils.js";

const SESSION_RECALL_SCHEMA_VERSION = 1;

interface RecallRow {
  user_id: string;
  session_id: string;
  title: string;
  summary: string;
  summary_source: string;
  keywords_json: string;
  channel: string | null;
  pinned: number;
  visible_message_count: number;
  turn_count: number;
  total_visible_chars: number;
  meaningful: number;
  first_user_text: string;
  last_visible_text: string;
  search_text: string;
  summary_turn_count: number;
  summary_updated_at: number;
  content_hash: string;
  vector_hash: string;
  created_at: number;
  updated_at: number;
  rank?: number;
}

function mapRow(row: RecallRow): SessionRecallEntry {
  let keywords: string[] = [];
  try {
    const parsed = JSON.parse(row.keywords_json);
    if (Array.isArray(parsed)) {
      keywords = parsed.filter((k): k is string => typeof k === "string");
    }
  } catch {
    keywords = [];
  }
  return {
    userId: row.user_id,
    sessionId: row.session_id,
    title: row.title,
    summary: row.summary,
    summarySource:
      row.summary_source === "llm" || row.summary_source === "context_summary"
        ? row.summary_source
        : "fallback",
    keywords,
    channel: row.channel ?? undefined,
    pinned: Boolean(row.pinned),
    visibleMessageCount: Number(row.visible_message_count ?? 0),
    turnCount: Number(row.turn_count ?? 0),
    totalVisibleChars: Number(row.total_visible_chars ?? 0),
    meaningful: Boolean(row.meaningful),
    firstUserText: row.first_user_text,
    lastVisibleText: row.last_visible_text,
    searchText: row.search_text,
    summaryTurnCount: Number(row.summary_turn_count ?? 0),
    summaryUpdatedAt: Number(row.summary_updated_at ?? 0),
    contentHash: row.content_hash,
    vectorHash: row.vector_hash,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface SQLiteSessionRecallStoreOptions {
  /** Shared `DatabaseSync` handle (e.g. from `SQLiteStorage.getRawDatabase()`). */
  db?: any;
  /** Standalone SQLite path when `db` is not supplied. */
  dbPath?: string;
  ownsConnection?: boolean;
  tokenizer?: SQLiteFtsTokenizer;
}

/**
 * SQLite-backed `ISessionRecallStore` using a physically separate table family
 * (`ai_session_recall_entries` + external-content FTS5 `ai_session_recall_fts`).
 * Updating recall summaries never mutates `ai_sessions.version`, avoiding CAS conflicts.
 */
export class SQLiteSessionRecallStore implements ISessionRecallStore {
  public readonly hasFTS5: boolean;
  private readonly db: any;
  private readonly ownsConnection: boolean;
  private readonly tokenizer: SQLiteFtsTokenizer;
  private readonly stmtCache: StatementCache;

  constructor(options: SQLiteSessionRecallStoreOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.ownsConnection = options.ownsConnection ?? false;
    } else {
      const dbPath = options.dbPath ?? "./data/ai-session.db";
      this.db = openSQLiteDatabase(
        dbPath,
        `Failed to initialize SQLite session recall database at ${dbPath}`
      );
      this.ownsConnection = options.ownsConnection ?? true;
    }
    this.tokenizer = normalizeFtsTokenizer(options.tokenizer);
    this.stmtCache = new StatementCache(this.db, MAX_CACHED_STATEMENTS);
    applySQLitePragmas(this.db, this.ownsConnection);
    this.hasFTS5 = this.initTables();
  }

  private getStatement(sql: string): any {
    return this.stmtCache.get(sql);
  }

  private initTables(): boolean {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_session_recall_entries (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        summary_source TEXT NOT NULL DEFAULT 'fallback',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        channel TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        visible_message_count INTEGER NOT NULL DEFAULT 0,
        turn_count INTEGER NOT NULL DEFAULT 0,
        total_visible_chars INTEGER NOT NULL DEFAULT 0,
        meaningful INTEGER NOT NULL DEFAULT 0,
        first_user_text TEXT NOT NULL DEFAULT '',
        last_visible_text TEXT NOT NULL DEFAULT '',
        search_text TEXT NOT NULL DEFAULT '',
        summary_turn_count INTEGER NOT NULL DEFAULT 0,
        summary_updated_at INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT '',
        vector_hash TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_recall_user_updated
        ON ai_session_recall_entries(user_id, meaningful, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_recall_user_channel
        ON ai_session_recall_entries(user_id, channel, updated_at DESC);
      CREATE TABLE IF NOT EXISTS ai_schema_migrations (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);

    this.db
      .prepare(
        `INSERT INTO ai_schema_migrations (component, version, applied_at)
         VALUES ('session_recall_storage', ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           version = MAX(ai_schema_migrations.version, excluded.version),
           applied_at = excluded.applied_at`
      )
      .run(SESSION_RECALL_SCHEMA_VERSION, Date.now());

    return this.initFts();
  }

  private initFts(): boolean {
    try {
      const existing = this.db
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_session_recall_fts'`
        )
        .get() as { sql?: string } | undefined;

      const expectedToken =
        this.tokenizer === "trigram" ? "tokenize='trigram'" : "tokenize='unicode61'";
      const needsRebuild =
        existing?.sql !== undefined &&
        !existing.sql.toLowerCase().replace(/\s+/g, "").includes(expectedToken.replace(/'/g, ""));

      if (needsRebuild) {
        this.db.exec(`
          DROP TRIGGER IF EXISTS trg_recall_ai;
          DROP TRIGGER IF EXISTS trg_recall_ad;
          DROP TRIGGER IF EXISTS trg_recall_au;
          DROP TABLE IF EXISTS ai_session_recall_fts;
        `);
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_session_recall_fts USING fts5(
          title,
          summary,
          keywords_json,
          search_text,
          content='ai_session_recall_entries',
          content_rowid='rowid',
          tokenize='${this.tokenizer}'
        );
        CREATE TRIGGER IF NOT EXISTS trg_recall_ai AFTER INSERT ON ai_session_recall_entries BEGIN
          INSERT INTO ai_session_recall_fts(rowid, title, summary, keywords_json, search_text)
          VALUES (new.rowid, new.title, new.summary, new.keywords_json, new.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_recall_ad AFTER DELETE ON ai_session_recall_entries BEGIN
          INSERT INTO ai_session_recall_fts(ai_session_recall_fts, rowid, title, summary, keywords_json, search_text)
          VALUES ('delete', old.rowid, old.title, old.summary, old.keywords_json, old.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_recall_au AFTER UPDATE ON ai_session_recall_entries BEGIN
          INSERT INTO ai_session_recall_fts(ai_session_recall_fts, rowid, title, summary, keywords_json, search_text)
          VALUES ('delete', old.rowid, old.title, old.summary, old.keywords_json, old.search_text);
          INSERT INTO ai_session_recall_fts(rowid, title, summary, keywords_json, search_text)
          VALUES (new.rowid, new.title, new.summary, new.keywords_json, new.search_text);
        END;
      `);

      if (needsRebuild) {
        this.db.exec(
          `INSERT INTO ai_session_recall_fts(ai_session_recall_fts) VALUES ('rebuild');`
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  upsert(entry: SessionRecallEntry): void {
    const stmt = this.getStatement(`
      INSERT INTO ai_session_recall_entries (
        user_id, session_id, title, summary, summary_source, keywords_json, channel, pinned,
        visible_message_count, turn_count, total_visible_chars, meaningful,
        first_user_text, last_visible_text, search_text,
        summary_turn_count, summary_updated_at, content_hash, vector_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, session_id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        summary_source = excluded.summary_source,
        keywords_json = excluded.keywords_json,
        channel = excluded.channel,
        pinned = excluded.pinned,
        visible_message_count = excluded.visible_message_count,
        turn_count = excluded.turn_count,
        total_visible_chars = excluded.total_visible_chars,
        meaningful = excluded.meaningful,
        first_user_text = excluded.first_user_text,
        last_visible_text = excluded.last_visible_text,
        search_text = excluded.search_text,
        summary_turn_count = excluded.summary_turn_count,
        summary_updated_at = excluded.summary_updated_at,
        content_hash = excluded.content_hash,
        vector_hash = excluded.vector_hash,
        updated_at = excluded.updated_at
    `);
    runInTransaction(this.db, () => {
      stmt.run(
        entry.userId,
        entry.sessionId,
        entry.title,
        entry.summary,
        entry.summarySource,
        JSON.stringify(entry.keywords),
        entry.channel ?? null,
        entry.pinned ? 1 : 0,
        entry.visibleMessageCount,
        entry.turnCount,
        entry.totalVisibleChars,
        entry.meaningful ? 1 : 0,
        entry.firstUserText,
        entry.lastVisibleText,
        entry.searchText,
        entry.summaryTurnCount,
        entry.summaryUpdatedAt,
        entry.contentHash,
        entry.vectorHash,
        entry.createdAt,
        entry.updatedAt
      );
    });
  }

  get(userId: string, sessionId: string): SessionRecallEntry | null {
    const row = this.getStatement(
      `SELECT * FROM ai_session_recall_entries WHERE user_id = ? AND session_id = ?`
    ).get(userId, sessionId) as RecallRow | undefined;
    return row ? mapRow(row) : null;
  }

  delete(userId: string, sessionId: string): boolean {
    return runInTransaction(this.db, () => {
      const info = this.getStatement(
        `DELETE FROM ai_session_recall_entries WHERE user_id = ? AND session_id = ?`
      ).run(userId, sessionId);
      return Number(info?.changes ?? 0) > 0;
    });
  }

  private buildFilterClauses(
    filter: SessionRecallListFilter,
    alias = ""
  ): { where: string; params: unknown[] } {
    const p = alias ? `${alias}.` : "";
    const clauses: string[] = [`${p}user_id = ?`];
    const params: unknown[] = [filter.userId];

    if (filter.excludeEmpty !== false) {
      clauses.push(`${p}meaningful = 1`);
    }
    if (filter.after !== undefined) {
      clauses.push(`${p}updated_at >= ?`);
      params.push(filter.after);
    }
    if (filter.before !== undefined) {
      clauses.push(`${p}updated_at <= ?`);
      params.push(filter.before);
    }
    if (filter.excludeSessionIds && filter.excludeSessionIds.length > 0) {
      clauses.push(
        `${p}session_id NOT IN (${filter.excludeSessionIds.map(() => "?").join(", ")})`
      );
      params.push(...filter.excludeSessionIds);
    }
    if (filter.channels && filter.channels.length > 0) {
      clauses.push(`${p}channel IN (${filter.channels.map(() => "?").join(", ")})`);
      params.push(...filter.channels);
    }
    if (filter.excludeChannels && filter.excludeChannels.length > 0) {
      clauses.push(
        `(${p}channel IS NULL OR ${p}channel NOT IN (${filter.excludeChannels.map(() => "?").join(", ")}))`
      );
      params.push(...filter.excludeChannels);
    }
    return { where: clauses.join(" AND "), params };
  }

  list(filter: SessionRecallListFilter): SessionRecallEntry[] {
    const { where, params } = this.buildFilterClauses(filter);
    const limit = filter.limit !== undefined ? Math.max(0, filter.limit) : 100;
    const rows = this.db
      .prepare(
        `SELECT * FROM ai_session_recall_entries WHERE ${where} ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...params, limit) as RecallRow[];
    return rows.map(mapRow);
  }

  searchFts(
    query: string,
    filter: SessionRecallListFilter,
    limit: number
  ): SessionRecallFtsHit[] {
    const safeLimit = Math.max(0, limit);
    if (safeLimit === 0) return [];

    if (this.hasFTS5) {
      const matchQuery = buildRecallFtsMatchQuery(query);
      if (matchQuery) {
        try {
          const { where, params } = this.buildFilterClauses(filter, "e");
          // Title, summary, and keywords carry higher weights than body text.
          const rows = this.db
            .prepare(
              `SELECT e.*, bm25(ai_session_recall_fts, 3.0, 2.5, 2.5, 1.0) AS rank
               FROM ai_session_recall_fts
               JOIN ai_session_recall_entries e ON e.rowid = ai_session_recall_fts.rowid
               WHERE ai_session_recall_fts MATCH ? AND ${where}
               ORDER BY rank ASC, e.updated_at DESC
               LIMIT ?`
            )
            .all(matchQuery, ...params, safeLimit) as RecallRow[];
          if (rows.length > 0) {
            return rows.map((row) => ({
              entry: mapRow(row),
              // bm25() returns smaller/more-negative numbers for stronger matches.
              rawScore: Math.max(0.01, -Number(row.rank ?? 0) + 1),
            }));
          }
        } catch {
          // Fall through to LIKE fallback
        }
      }
    }

    // Substring fallback (covers CJK 2-char matches under unicode61 or FTS-less SQLite builds)
    const trimmed = query.trim();
    if (!trimmed) return [];
    const { where, params } = this.buildFilterClauses(filter);
    const pattern = `%${trimmed.replace(/[%_\\]/g, "\\$&")}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM ai_session_recall_entries
         WHERE ${where}
           AND (
             title LIKE ? ESCAPE '\\'
             OR summary LIKE ? ESCAPE '\\'
             OR keywords_json LIKE ? ESCAPE '\\'
             OR search_text LIKE ? ESCAPE '\\'
           )
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(...params, pattern, pattern, pattern, pattern, safeLimit) as RecallRow[];
    return rows.map((row) => {
      const entry = mapRow(row);
      const qLower = trimmed.toLowerCase();
      let score = 1;
      if (entry.title.toLowerCase().includes(qLower)) score += 3;
      if (entry.summary.toLowerCase().includes(qLower)) score += 2.5;
      if (entry.keywords.some((k) => k.toLowerCase().includes(qLower))) score += 2.5;
      return { entry, rawScore: score };
    });
  }

  getStats() {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN meaningful = 1 THEN 1 ELSE 0 END) AS meaningful_cnt,
           SUM(CASE WHEN summary_source = 'llm' THEN 1 ELSE 0 END) AS llm_cnt
         FROM ai_session_recall_entries`
      )
      .get() as { total?: number; meaningful_cnt?: number; llm_cnt?: number } | undefined;
    return {
      entries: Number(row?.total ?? 0),
      meaningfulEntries: Number(row?.meaningful_cnt ?? 0),
      llmSummarizedEntries: Number(row?.llm_cnt ?? 0),
      hasFTS5: this.hasFTS5,
    };
  }

  close(): void {
    this.stmtCache.clear();
    if (this.ownsConnection && typeof this.db.close === "function") {
      this.db.close();
    }
  }
}
