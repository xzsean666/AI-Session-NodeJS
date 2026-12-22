import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { StorageError } from "../types/errors.js";
import { extractQueryKeywords, normalizeKeywords } from "../memory/tag-utils.js";
import type {
  KeywordDocFrequencyResult,
  MemoryEvent,
  MemoryEventAction,
  MemoryKind,
  MemoryListFilter,
  MemoryRecord,
  MemoryRecordInput,
  MemoryRecordPatch,
  MemoryStats,
  MemoryStatus,
  MemoryTagSummary,
} from "../types/memory.js";
import type {
  IMemoryStorage,
  MemoryFTSQueryHit,
  MemoryFTSQueryOptions,
  MemoryKeywordQueryHit,
  MemoryKeywordQueryOptions,
  MemoryPruneResult,
} from "./memory-storage-interface.js";

const MEMORY_SCHEMA_VERSION = 2;

function loadDatabaseSyncClass(): any {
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

function escapeLike(str: string): string {
  return str.replace(/[%_\\]/g, "\\$&");
}

function sanitizeFtsQueryTokens(query: string): string[] {
  const cleaned = query.replace(/["'^*()\-:+{}[\]]/g, " ").trim();
  if (!cleaned) return [];

  const tokens = extractQueryKeywords(cleaned, { minLength: 2, maxLength: 32, maxCount: 24 });
  const set = new Set<string>(tokens);
  const rawWords = cleaned.split(/[\s,，.。!！?？;；:：、/\\]+/);
  for (let i = 0; i < rawWords.length; i++) {
    const w = rawWords[i].trim().toLowerCase();
    if (w.length >= 2) set.add(w);
  }
  const result: string[] = [];
  for (const w of set) {
    if (!/^(and|or|not|near)$/i.test(w)) {
      result.push(w);
      if (result.length >= 20) break;
    }
  }
  return result;
}

function buildFtsKeywordsText(summary: string, keywords: string[]): string {
  const extra = extractQueryKeywords(summary, { minLength: 2, maxLength: 32, maxCount: 40 });
  const set = new Set<string>([...keywords, ...extra]);
  return Array.from(set).join(" ");
}

export interface SQLiteMemoryStorageOptions {
  /** Shared `DatabaseSync` instance (e.g., from `SQLiteStorage.getRawDatabase()`). */
  db?: any;
  /** Standalone database path (used when `db` is not provided). Defaults to `./data/ai-session.db`. */
  dbPath?: string;
  /** Whether this store owns and should close the DB connection on `close()`. */
  ownsConnection?: boolean;
}

interface RawMemoryRow {
  id: string;
  scope: string;
  summary: string;
  kind: string;
  importance: number;
  pinned: number;
  status: string;
  supersedes_id: string | null;
  content_hash: string;
  tokens: number;
  source_user_id: string | null;
  source_session_id: string | null;
  source_msg_id: string | null;
  keywords_json: string;
  metadata_json: string;
  hit_count: number;
  last_accessed_at: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
}

/**
 * Production SQLite persistence engine for persistent memories.
 * Uses Node.js native `node:sqlite` (`DatabaseSync`) with zero external dependencies.
 * Supports dual indexing: structured keyword inverted index + FTS5 BM25 (with graceful degradation).
 */
export class SQLiteMemoryStorage implements IMemoryStorage {
  public readonly dbPath?: string;
  private readonly db: any;
  private readonly ownsConnection: boolean;
  private readonly statements = new Map<string, any>();
  private readonly idfCache = new Map<string, KeywordDocFrequencyResult>();
  private hasFTS5 = false;
  private initialized = false;
  private closed = false;

  private invalidateIdfCache(): void {
    if (this.idfCache.size > 0) {
      this.idfCache.clear();
    }
  }

  constructor(options: SQLiteMemoryStorageOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.dbPath = options.dbPath;
      this.ownsConnection = options.ownsConnection ?? false;
    } else {
      this.dbPath = options.dbPath ?? "./data/ai-session.db";
      this.ownsConnection = options.ownsConnection ?? true;
      if (this.dbPath !== ":memory:") {
        const dir = path.dirname(path.resolve(this.dbPath));
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      }
      const DatabaseSync = loadDatabaseSyncClass();
      try {
        this.db = new DatabaseSync(this.dbPath);
      } catch (err: unknown) {
        throw new StorageError(`Failed to initialize SQLite memory database at ${this.dbPath}`, {
          cause: err,
        });
      }
    }

    this.init();
  }

  /**
   * Returns whether SQLite FTS5 is available and active on this connection.
   */
  supportsFTS5(): boolean {
    return this.hasFTS5;
  }

  private getStatement(sql: string): any {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  init(): void {
    if (this.initialized) return;

    try {
      if (this.ownsConnection) {
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.db.exec("PRAGMA busy_timeout = 5000;");
        this.db.exec("PRAGMA synchronous = NORMAL;");
        this.db.exec("PRAGMA cache_size = -64000;");
        this.db.exec("PRAGMA temp_store = MEMORY;");
      }
      this.db.exec("PRAGMA foreign_keys = ON;");
    } catch {
      // ignore unsupported pragmas
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_memories (
        id                TEXT PRIMARY KEY,
        scope             TEXT NOT NULL,
        summary           TEXT NOT NULL,
        kind              TEXT NOT NULL DEFAULT 'fact',
        importance        REAL NOT NULL DEFAULT 0.5,
        pinned            INTEGER NOT NULL DEFAULT 0,
        status            TEXT NOT NULL DEFAULT 'active',
        supersedes_id     TEXT,
        content_hash      TEXT NOT NULL,
        tokens            INTEGER NOT NULL DEFAULT 0,
        source_user_id    TEXT,
        source_session_id TEXT,
        source_msg_id     TEXT,
        keywords_json     TEXT NOT NULL DEFAULT '[]',
        metadata_json     TEXT NOT NULL DEFAULT '{}',
        hit_count         INTEGER NOT NULL DEFAULT 0,
        last_accessed_at  INTEGER,
        expires_at        INTEGER,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope_status_time
        ON ai_memories(scope, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_scope_hash
        ON ai_memories(scope, content_hash);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_msg_unique
        ON ai_memories(scope, source_msg_id, content_hash)
        WHERE source_msg_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS ai_memory_tags (
        memory_id  TEXT NOT NULL,
        scope      TEXT NOT NULL,
        tag        TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (memory_id, scope, tag),
        FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_memory_tags_lookup
        ON ai_memory_tags(scope, tag, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_tags_mem
        ON ai_memory_tags(memory_id, scope, tag);

      CREATE TABLE IF NOT EXISTS ai_memory_keywords (
        memory_id TEXT NOT NULL,
        scope     TEXT NOT NULL,
        keyword   TEXT NOT NULL,
        weight    REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (memory_id, scope, keyword),
        FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_memory_keywords_lookup
        ON ai_memory_keywords(scope, keyword, memory_id);

      CREATE TABLE IF NOT EXISTS ai_memory_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id  TEXT NOT NULL,
        scope      TEXT NOT NULL,
        action     TEXT NOT NULL,
        detail     TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_events_mid
        ON ai_memory_events(memory_id, created_at DESC);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_memories_fts USING fts5(
          summary,
          keywords_text,
          memory_id UNINDEXED,
          scope UNINDEXED
        );
      `);
      this.hasFTS5 = true;
    } catch {
      this.hasFTS5 = false;
    }

    try {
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
           VALUES ('persistent_memory', ?, ?)
           ON CONFLICT(component) DO UPDATE SET
             version = CASE WHEN excluded.version > ai_schema_migrations.version THEN excluded.version ELSE ai_schema_migrations.version END,
             applied_at = CASE WHEN excluded.version > ai_schema_migrations.version THEN excluded.applied_at ELSE ai_schema_migrations.applied_at END`
        )
        .run(MEMORY_SCHEMA_VERSION, Date.now());
    } catch {
      // ignore if restricted
    }

    try {
      const row = this.db.prepare("PRAGMA user_version;").get() as { user_version?: number } | undefined;
      const version = Number(row?.user_version ?? 0);
      if (version < MEMORY_SCHEMA_VERSION) {
        this.db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION};`);
      }
    } catch {
      // ignore
    }

    this.initialized = true;
  }

  private getTagsForMemory(memoryId: string): string[] {
    const stmt = this.getStatement(
      "SELECT tag FROM ai_memory_tags WHERE memory_id = ? ORDER BY tag ASC"
    );
    const rows = stmt.all(memoryId) as Array<{ tag: string }>;
    return rows.map((r) => r.tag);
  }

  private hydrateRow(row: RawMemoryRow, preloadedTags?: string[]): MemoryRecord {
    let keywords: string[] = [];
    let metadata: Record<string, unknown> | undefined;
    if (row.keywords_json && row.keywords_json !== "[]") {
      try {
        const parsed = JSON.parse(row.keywords_json);
        if (Array.isArray(parsed)) keywords = parsed;
      } catch {
        keywords = [];
      }
    }
    if (row.metadata_json && row.metadata_json !== "{}") {
      try {
        const parsed = JSON.parse(row.metadata_json);
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
          metadata = parsed;
        }
      } catch {
        metadata = undefined;
      }
    }

    return {
      id: row.id,
      scope: row.scope,
      tags: preloadedTags ?? this.getTagsForMemory(row.id),
      summary: row.summary,
      kind: row.kind as MemoryKind,
      importance: row.importance,
      pinned: row.pinned === 1,
      status: row.status as MemoryStatus,
      supersedesId: row.supersedes_id ?? undefined,
      contentHash: row.content_hash,
      tokens: row.tokens,
      sourceUserId: row.source_user_id ?? undefined,
      sourceSessionId: row.source_session_id ?? undefined,
      sourceMsgId: row.source_msg_id ?? undefined,
      keywords,
      metadata,
      hitCount: row.hit_count,
      lastAccessedAt: row.last_accessed_at ?? undefined,
      expiresAt: row.expires_at ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private batchLoadTags(ids: string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const sql = `SELECT memory_id, tag FROM ai_memory_tags WHERE memory_id IN (${placeholders}) ORDER BY tag ASC`;
    const rows = this.getStatement(sql).all(...ids) as Array<{ memory_id: string; tag: string }>;
    for (const r of rows) {
      let arr = map.get(r.memory_id);
      if (!arr) {
        arr = [];
        map.set(r.memory_id, arr);
      }
      arr.push(r.tag);
    }
    return map;
  }

  private syncFtsRow(id: string, scope: string, summary: string, keywords: string[], status: MemoryStatus): void {
    if (!this.hasFTS5) return;
    try {
      this.getStatement("DELETE FROM ai_memories_fts WHERE memory_id = ?").run(id);
      if (status === "active") {
        const keywordsText = buildFtsKeywordsText(summary, keywords);
        this.getStatement(
          "INSERT INTO ai_memories_fts (summary, keywords_text, memory_id, scope) VALUES (?, ?, ?, ?)"
        ).run(summary, keywordsText, id, scope);
      }
    } catch {
      // gracefully ignore FTS sync failures
    }
  }

  save(input: MemoryRecordInput): MemoryRecord {
    const now = Date.now();
    const id = input.id ?? `mem_${randomUUID()}`;
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;
    const kind: MemoryKind = input.kind ?? "fact";
    const importance = Math.max(0, Math.min(1, input.importance ?? 0.5));
    const pinned = Boolean(input.pinned);
    const status: MemoryStatus = input.status ?? "active";
    const normalizedTags = Array.from(new Set(input.tags.filter(Boolean)));
    const normalizedKeywords = normalizeKeywords(input.keywords, {
      minLength: 2,
      maxLength: 32,
      maxCount: 32,
    });

    this.runInTransaction(() => {
      this.getStatement(`
        INSERT INTO ai_memories (
          id, scope, summary, kind, importance, pinned, status, supersedes_id,
          content_hash, tokens, source_user_id, source_session_id, source_msg_id,
          keywords_json, metadata_json, hit_count, last_accessed_at, expires_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)
      `).run(
        id,
        input.scope,
        input.summary,
        kind,
        importance,
        pinned ? 1 : 0,
        status,
        input.supersedesId ?? null,
        input.contentHash,
        input.tokens,
        input.sourceUserId ?? null,
        input.sourceSessionId ?? null,
        input.sourceMsgId ?? null,
        JSON.stringify(normalizedKeywords),
        JSON.stringify(input.metadata ?? {}),
        input.expiresAt ?? null,
        createdAt,
        updatedAt
      );

      const insertTag = this.getStatement(
        "INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)"
      );
      for (const tag of normalizedTags) {
        insertTag.run(id, input.scope, tag, createdAt);
      }

      const insertKw = this.getStatement(
        "INSERT OR REPLACE INTO ai_memory_keywords (memory_id, scope, keyword, weight) VALUES (?, ?, ?, ?)"
      );
      for (const kw of normalizedKeywords) {
        insertKw.run(id, input.scope, kw, 1.0);
      }

      this.syncFtsRow(id, input.scope, input.summary, normalizedKeywords, status);
    });

    this.invalidateIdfCache();
    return this.getById(id)!;
  }

  getById(id: string): MemoryRecord | null {
    const row = this.getStatement("SELECT * FROM ai_memories WHERE id = ?").get(id) as
      | RawMemoryRow
      | undefined;
    if (!row) return null;
    return this.hydrateRow(row);
  }

  update(id: string, patch: MemoryRecordPatch): MemoryRecord | null {
    const existing = this.getById(id);
    if (!existing) return null;

    const updatedAt = patch.updatedAt ?? Date.now();
    const summary = patch.summary ?? existing.summary;
    const kind = patch.kind ?? existing.kind;
    const importance =
      patch.importance !== undefined ? Math.max(0, Math.min(1, patch.importance)) : existing.importance;
    const pinned = patch.pinned ?? existing.pinned;
    const status = patch.status ?? existing.status;
    const supersedesId = patch.supersedesId !== undefined ? patch.supersedesId : existing.supersedesId;
    const contentHash = patch.contentHash ?? existing.contentHash;
    const tokens = patch.tokens ?? existing.tokens;
    const keywords = patch.keywords
      ? normalizeKeywords(patch.keywords, { minLength: 2, maxLength: 32, maxCount: 32 })
      : existing.keywords;
    const tags = patch.tags
      ? Array.from(new Set(patch.tags.filter(Boolean)))
      : existing.tags;
    const metadata = patch.metadata !== undefined ? patch.metadata : existing.metadata;
    const expiresAt = patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt;

    this.runInTransaction(() => {
      this.getStatement(`
        UPDATE ai_memories
        SET summary = ?, kind = ?, importance = ?, pinned = ?, status = ?,
            supersedes_id = ?, content_hash = ?, tokens = ?, keywords_json = ?,
            metadata_json = ?, expires_at = ?, updated_at = ?
        WHERE id = ?
      `).run(
        summary,
        kind,
        importance,
        pinned ? 1 : 0,
        status,
        supersedesId ?? null,
        contentHash,
        tokens,
        JSON.stringify(keywords),
        JSON.stringify(metadata ?? {}),
        expiresAt ?? null,
        updatedAt,
        id
      );

      if (patch.tags !== undefined) {
        this.getStatement("DELETE FROM ai_memory_tags WHERE memory_id = ?").run(id);
        const insertTag = this.getStatement(
          "INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)"
        );
        for (const tag of tags) {
          insertTag.run(id, existing.scope, tag, existing.createdAt);
        }
      }

      if (patch.keywords !== undefined) {
        this.getStatement("DELETE FROM ai_memory_keywords WHERE memory_id = ?").run(id);
        const insertKw = this.getStatement(
          "INSERT OR REPLACE INTO ai_memory_keywords (memory_id, scope, keyword, weight) VALUES (?, ?, ?, ?)"
        );
        for (const kw of keywords) {
          insertKw.run(id, existing.scope, kw, 1.0);
        }
      }

      if (patch.summary !== undefined || patch.keywords !== undefined || patch.status !== undefined) {
        this.syncFtsRow(id, existing.scope, summary, keywords, status);
      }
    });

    this.invalidateIdfCache();
    return this.getById(id);
  }

  delete(id: string, hardDelete: boolean = false): boolean {
    const existing = this.getById(id);
    if (!existing) return false;

    if (hardDelete) {
      this.runInTransaction(() => {
        if (this.hasFTS5) {
          try {
            this.getStatement("DELETE FROM ai_memories_fts WHERE memory_id = ?").run(id);
          } catch {
            // ignore
          }
        }
        this.getStatement("DELETE FROM ai_memories WHERE id = ?").run(id);
      });
      this.invalidateIdfCache();
      return true;
    }

    const updated = this.update(id, { status: "deleted" });
    return updated !== null;
  }

  findByContentHash(scope: string, contentHash: string): MemoryRecord | null {
    const row = this.getStatement(`
      SELECT * FROM ai_memories
      WHERE scope = ? AND content_hash = ? AND status = 'active'
      ORDER BY created_at DESC
      LIMIT 1
    `).get(scope, contentHash) as RawMemoryRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  findBySourceMessage(scope: string, sourceMsgId: string, contentHash?: string): MemoryRecord | null {
    const row = contentHash
      ? (this.getStatement(`
          SELECT * FROM ai_memories
          WHERE scope = ? AND source_msg_id = ? AND content_hash = ?
          LIMIT 1
        `).get(scope, sourceMsgId, contentHash) as RawMemoryRow | undefined)
      : (this.getStatement(`
          SELECT * FROM ai_memories
          WHERE scope = ? AND source_msg_id = ?
          ORDER BY created_at DESC
          LIMIT 1
        `).get(scope, sourceMsgId) as RawMemoryRow | undefined);
    return row ? this.hydrateRow(row) : null;
  }

  queryByKeywords(options: MemoryKeywordQueryOptions): MemoryKeywordQueryHit[] {
    const { scope, tags, keywords } = options;
    if (!tags.length || !keywords.length) return [];

    const uniqueKeywords = Array.from(new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)));
    if (uniqueKeywords.length === 0) return [];

    const limit = options.limit ?? 80;
    const matchMode = options.matchMode ?? "any";
    const now = options.now ?? Date.now();
    const cutoff = options.lookbackDays !== undefined
      ? now - options.lookbackDays * 86400_000
      : undefined;

    const tagPlaceholders = tags.map(() => "?").join(", ");
    // Step 1: fast per-keyword covering-index range seeks (avoids SQLite OR full-scope scan & 3 temp B-trees).
    // Uses plain string[] per memory_id instead of Set to avoid hundreds of Set allocations per query.
    const hitMap = new Map<string, string[]>();
    const singleKwSql = `
      SELECT k.memory_id, k.keyword
      FROM ai_memory_keywords k
      INDEXED BY idx_memory_keywords_lookup
      WHERE k.scope = ?
        AND k.keyword >= ? AND k.keyword < ?
        AND EXISTS (
          SELECT 1 FROM ai_memory_tags t
          WHERE t.memory_id = k.memory_id AND t.scope = k.scope AND t.tag IN (${tagPlaceholders})
        )
    `;
    const exactKwSql = `
      SELECT k.memory_id, k.keyword
      FROM ai_memory_keywords k
      INDEXED BY idx_memory_keywords_lookup
      WHERE k.scope = ?
        AND k.keyword = ?
        AND EXISTS (
          SELECT 1 FROM ai_memory_tags t
          WHERE t.memory_id = k.memory_id AND t.scope = k.scope AND t.tag IN (${tagPlaceholders})
        )
    `;
    const prefixStmt = this.getStatement(singleKwSql);
    const exactStmt = this.getStatement(exactKwSql);

    for (const kw of uniqueKeywords) {
      const kwRows = (
        kw.length >= 2
          ? prefixStmt.all(scope, kw, `${kw}\uffff`, ...tags)
          : exactStmt.all(scope, kw, ...tags)
      ) as Array<{ memory_id: string; keyword: string }>;

      for (let i = 0; i < kwRows.length; i++) {
        const r = kwRows[i];
        let arr = hitMap.get(r.memory_id);
        if (!arr) {
          hitMap.set(r.memory_id, [r.keyword]);
        } else if (!arr.includes(r.keyword)) {
          arr.push(r.keyword);
        }
      }
    }

    if (hitMap.size === 0) return [];

    // Filter matchMode === "all" before hydrating full rows
    const candidateIds: string[] = [];
    const candidateMeta = new Map<string, { matchedQueryTerms: string[]; exactMatches: number; prefixMatches: number }>();

    for (const [memId, storedArr] of hitMap.entries()) {
      const matchedQueryTerms: string[] = [];
      let exactMatches = 0;
      let prefixMatches = 0;

      for (const qk of uniqueKeywords) {
        if (storedArr.includes(qk)) {
          matchedQueryTerms.push(qk);
          exactMatches++;
        } else if (qk.length >= 2) {
          let foundPrefix = false;
          for (let j = 0; j < storedArr.length; j++) {
            if (storedArr[j].startsWith(qk)) {
              foundPrefix = true;
              break;
            }
          }
          if (foundPrefix) {
            matchedQueryTerms.push(qk);
            prefixMatches++;
          }
        }
      }

      if (matchMode === "all" && matchedQueryTerms.length < uniqueKeywords.length) {
        continue;
      }

      if (matchedQueryTerms.length > 0) {
        candidateIds.push(memId);
        candidateMeta.set(memId, { matchedQueryTerms, exactMatches, prefixMatches });
      }
    }

    if (candidateIds.length === 0) return [];

    // Step 2: if candidateIds exceeds limit and matchMode is "any", fetch via SQL ORDER BY + LIMIT
    // directly for <= 400 IDs so we never transfer/JSON-parse excess rows.
    const loadedRows: RawMemoryRow[] = [];
    if (candidateIds.length <= 400) {
      const idPlaceholders = candidateIds.map(() => "?").join(", ");
      const rowSql = cutoff !== undefined
        ? `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND created_at >= ? ORDER BY created_at DESC LIMIT ?`
        : `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?`;
      const rowParams: any[] = [...candidateIds, now];
      if (cutoff !== undefined) rowParams.push(cutoff);
      rowParams.push(limit);
      loadedRows.push(...(this.getStatement(rowSql).all(...rowParams) as RawMemoryRow[]));
    } else {
      const MAX_BIND = 400;
      for (let i = 0; i < candidateIds.length; i += MAX_BIND) {
        const slice = candidateIds.slice(i, i + MAX_BIND);
        const idPlaceholders = slice.map(() => "?").join(", ");
        const rowSql = cutoff !== undefined
          ? `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND created_at >= ?`
          : `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)`;
        const rowParams: any[] = [...slice, now];
        if (cutoff !== undefined) rowParams.push(cutoff);
        loadedRows.push(...(this.getStatement(rowSql).all(...rowParams) as RawMemoryRow[]));
      }
      loadedRows.sort((a, b) => b.created_at - a.created_at);
      loadedRows.length = Math.min(loadedRows.length, limit);
    }

    if (loadedRows.length === 0) return [];
    const tagMap = this.batchLoadTags(loadedRows.map((r) => r.id));

    return loadedRows.map((row) => {
      const meta = candidateMeta.get(row.id)!;
      return {
        memory: this.hydrateRow(row, tagMap.get(row.id) ?? []),
        matchedKeywords: meta.matchedQueryTerms,
        exactMatches: meta.exactMatches,
        prefixMatches: meta.prefixMatches,
      };
    });
  }

  queryByFTS(options: MemoryFTSQueryOptions): MemoryFTSQueryHit[] {
    if (!this.hasFTS5) return [];
    const { scope, tags, query } = options;
    if (!tags.length || !query.trim()) return [];

    const words = sanitizeFtsQueryTokens(query);
    if (words.length === 0) return [];

    const ftsMatch = words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" OR ");
    const limit = options.limit ?? 80;
    const now = options.now ?? Date.now();
    const cutoff = options.lookbackDays !== undefined
      ? now - options.lookbackDays * 86400_000
      : undefined;

    const tagPlaceholders = tags.map(() => "?").join(", ");
    const params: any[] = [ftsMatch, scope, now, ...tags];
    let timeClause = "";
    if (cutoff !== undefined) {
      timeClause = "AND m.created_at >= ?";
      params.push(cutoff);
    }
    params.push(limit);

    try {
      const innerLimit = Math.min(Math.max(limit * 2, 120), 250);
      // CROSS JOIN forces SQLite to drive from the bounded FTS5 hits -> primary-key lookup on ai_memories
      // instead of scanning all active rows in `idx_memories_scope_status_time`.
      const sql = `
        SELECT m.*, f.rank_score
        FROM (
          SELECT memory_id, bm25(ai_memories_fts) AS rank_score
          FROM ai_memories_fts
          WHERE ai_memories_fts MATCH ?
          ORDER BY rank_score ASC
          LIMIT ?
        ) f
        CROSS JOIN ai_memories m ON m.id = f.memory_id
        WHERE m.scope = ?
          AND m.status = 'active'
          AND (m.expires_at IS NULL OR m.expires_at > ?)
          AND EXISTS (
            SELECT 1 FROM ai_memory_tags t
            WHERE t.memory_id = m.id AND t.scope = m.scope AND t.tag IN (${tagPlaceholders})
          )
          ${timeClause}
        ORDER BY f.rank_score ASC, m.created_at DESC
        LIMIT ?
      `;

      const ftsParams: any[] = [ftsMatch, innerLimit, scope, now, ...tags];
      if (cutoff !== undefined) ftsParams.push(cutoff);
      ftsParams.push(limit);

      const rows = this.getStatement(sql).all(...ftsParams) as Array<RawMemoryRow & { rank_score: number }>;
      if (rows.length === 0) return [];
      const tagMap = this.batchLoadTags(rows.map((r) => r.id));
      return rows.map((row) => ({
        memory: this.hydrateRow(row, tagMap.get(row.id) ?? []),
        // SQLite bm25() returns negative scores where lower = better match; invert for intuitive positive scores.
        bm25Score: Number.isFinite(row.rank_score) ? -row.rank_score : 0,
      }));
    } catch {
      return [];
    }
  }

  getKeywordDocumentFrequencies(
    scope: string,
    tags: string[],
    keywords: string[]
  ): KeywordDocFrequencyResult {
    const frequencies = new Map<string, number>();
    if (!tags.length) {
      return { totalActiveMemories: 0, frequencies };
    }

    const sortedTags = [...tags].sort();
    const totalCacheKey = `${scope}\0${sortedTags.join("\x01")}`;
    let cachedTotal = this.idfCache.get(totalCacheKey)?.totalActiveMemories;

    if (cachedTotal === undefined) {
      const tagPlaceholders = sortedTags.map(() => "?").join(", ");
      const totalRow = this.getStatement(`
          SELECT COUNT(DISTINCT t.memory_id) AS cnt
          FROM ai_memory_tags t
          WHERE t.scope = ? AND t.tag IN (${tagPlaceholders})
        `).get(scope, ...sortedTags) as { cnt?: number } | undefined;
      cachedTotal = Number(totalRow?.cnt ?? 0);
      this.idfCache.set(totalCacheKey, { totalActiveMemories: cachedTotal, frequencies: new Map() });
    }

    const totalActiveMemories = cachedTotal;
    if (totalActiveMemories === 0 || keywords.length === 0) {
      return { totalActiveMemories, frequencies };
    }

    const uniqueKeywords = Array.from(new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)));
    if (uniqueKeywords.length === 0) {
      return { totalActiveMemories, frequencies };
    }

    const kwCacheMap = this.idfCache.get(totalCacheKey)!.frequencies;
    const missingKeywords: string[] = [];
    for (const kw of uniqueKeywords) {
      const hit = kwCacheMap.get(kw);
      if (hit !== undefined) {
        frequencies.set(kw, hit);
      } else {
        missingKeywords.push(kw);
      }
    }

    if (missingKeywords.length > 0) {
      const tagPlaceholders = sortedTags.map(() => "?").join(", ");
      const kwPlaceholders = missingKeywords.map(() => "?").join(", ");
      const rows = this.getStatement(`
          SELECT k.keyword, COUNT(DISTINCT k.memory_id) AS doc_count
          FROM ai_memory_keywords k
          INDEXED BY idx_memory_keywords_lookup
          JOIN ai_memory_tags t ON t.memory_id = k.memory_id AND t.scope = k.scope
          WHERE k.scope = ?
            AND k.keyword IN (${kwPlaceholders})
            AND t.scope = ?
            AND t.tag IN (${tagPlaceholders})
          GROUP BY k.keyword
        `).all(scope, ...missingKeywords, scope, ...sortedTags) as Array<{ keyword: string; doc_count: number }>;

      const found = new Set<string>();
      for (const r of rows) {
        const cnt = Number(r.doc_count ?? 0);
        frequencies.set(r.keyword, cnt);
        kwCacheMap.set(r.keyword, cnt);
        found.add(r.keyword);
      }
      for (const kw of missingKeywords) {
        if (!found.has(kw)) {
          kwCacheMap.set(kw, 0);
          frequencies.set(kw, 0);
        }
      }
    }

    return { totalActiveMemories, frequencies };
  }

  list(filter: MemoryListFilter = {}): MemoryRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    let joinTags = false;

    if (filter.scope) {
      clauses.push("m.scope = ?");
      params.push(filter.scope);
    }

    if (filter.tags && filter.tags.length > 0) {
      joinTags = true;
      clauses.push(`t.tag IN (${filter.tags.map(() => "?").join(", ")})`);
      params.push(...filter.tags);
    }

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length > 0) {
        clauses.push(`m.status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }

    if (filter.kind) {
      const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
      if (kinds.length > 0) {
        clauses.push(`m.kind IN (${kinds.map(() => "?").join(", ")})`);
        params.push(...kinds);
      }
    }

    if (filter.pinned !== undefined) {
      clauses.push("m.pinned = ?");
      params.push(filter.pinned ? 1 : 0);
    }

    if (filter.since !== undefined) {
      clauses.push("m.created_at >= ?");
      params.push(filter.since);
    }

    if (filter.until !== undefined) {
      clauses.push("m.created_at <= ?");
      params.push(filter.until);
    }

    let sql = `SELECT m.* FROM ai_memories m`;
    if (joinTags) {
      sql += " JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope";
    }
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    if (joinTags) {
      sql += " GROUP BY m.id";
    }
    sql += " ORDER BY m.created_at DESC";

    if (filter.limit !== undefined && filter.limit >= 0) {
      sql += " LIMIT ?";
      params.push(filter.limit);
      if (filter.offset !== undefined && filter.offset > 0) {
        sql += " OFFSET ?";
        params.push(filter.offset);
      }
    } else if (filter.offset !== undefined && filter.offset > 0) {
      sql += " LIMIT -1 OFFSET ?";
      params.push(filter.offset);
    }

    const rows = this.db.prepare(sql).all(...params) as RawMemoryRow[];
    return rows.map((r) => this.hydrateRow(r));
  }

  listTags(scope?: string): MemoryTagSummary[] {
    const sql = scope
      ? `
        SELECT
          t.scope,
          t.tag,
          COUNT(DISTINCT m.id) AS count,
          SUM(CASE WHEN m.status = 'active' THEN 1 ELSE 0 END) AS active_count,
          SUM(CASE WHEN m.status = 'active' AND m.pinned = 1 THEN 1 ELSE 0 END) AS pinned_count,
          MAX(m.updated_at) AS last_updated_at
        FROM ai_memory_tags t
        JOIN ai_memories m ON m.id = t.memory_id
        WHERE t.scope = ? AND m.status != 'deleted'
        GROUP BY t.scope, t.tag
        ORDER BY t.scope ASC, t.tag ASC
      `
      : `
        SELECT
          t.scope,
          t.tag,
          COUNT(DISTINCT m.id) AS count,
          SUM(CASE WHEN m.status = 'active' THEN 1 ELSE 0 END) AS active_count,
          SUM(CASE WHEN m.status = 'active' AND m.pinned = 1 THEN 1 ELSE 0 END) AS pinned_count,
          MAX(m.updated_at) AS last_updated_at
        FROM ai_memory_tags t
        JOIN ai_memories m ON m.id = t.memory_id
        WHERE m.status != 'deleted'
        GROUP BY t.scope, t.tag
        ORDER BY t.scope ASC, t.tag ASC
      `;

    const rows = (scope ? this.db.prepare(sql).all(scope) : this.db.prepare(sql).all()) as Array<{
      scope: string;
      tag: string;
      count: number;
      active_count: number;
      pinned_count: number;
      last_updated_at: number;
    }>;

    return rows.map((r) => ({
      scope: r.scope,
      tag: r.tag,
      count: Number(r.count ?? 0),
      activeCount: Number(r.active_count ?? 0),
      pinnedCount: Number(r.pinned_count ?? 0),
      lastUpdatedAt: Number(r.last_updated_at ?? 0),
    }));
  }

  getStats(scope?: string, tag?: string): MemoryStats {
    const clauses: string[] = [];
    const params: any[] = [];
    let joinTags = false;

    if (scope) {
      clauses.push("m.scope = ?");
      params.push(scope);
    }
    if (tag) {
      joinTags = true;
      clauses.push("t.tag = ?");
      params.push(tag);
    }

    const fromSql = joinTags
      ? "ai_memories m JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope"
      : "ai_memories m";
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const row = this.db
      .prepare(`
        SELECT
          COUNT(DISTINCT m.id) AS total,
          COUNT(DISTINCT CASE WHEN m.status = 'active' THEN m.id END) AS active,
          COUNT(DISTINCT CASE WHEN m.status = 'superseded' THEN m.id END) AS superseded,
          COUNT(DISTINCT CASE WHEN m.status = 'archived' THEN m.id END) AS archived,
          COUNT(DISTINCT CASE WHEN m.status = 'deleted' THEN m.id END) AS deleted,
          COUNT(DISTINCT CASE WHEN m.status = 'active' AND m.pinned = 1 THEN m.id END) AS pinned,
          COALESCE(SUM(DISTINCT CASE WHEN m.status = 'active' THEN m.tokens ELSE 0 END), 0) AS active_tokens
        FROM ${fromSql}
        ${whereSql}
      `)
      .get(...params) as Record<string, number> | undefined;

    // Accurate token sum avoiding DISTINCT collapse when two memories share same token count
    const tokRow = this.db
      .prepare(`
        SELECT COALESCE(SUM(tokens), 0) AS total_tokens
        FROM (
          SELECT DISTINCT m.id, m.tokens
          FROM ${fromSql}
          ${whereSql ? `${whereSql} AND m.status = 'active'` : "WHERE m.status = 'active'"}
        )
      `)
      .get(...params) as { total_tokens?: number } | undefined;

    const tagsCount = tag
      ? (Number(row?.total ?? 0) > 0 ? 1 : 0)
      : this.listTags(scope).length;

    return {
      totalMemories: Number(row?.total ?? 0),
      activeMemories: Number(row?.active ?? 0),
      supersededMemories: Number(row?.superseded ?? 0),
      archivedMemories: Number(row?.archived ?? 0),
      deletedMemories: Number(row?.deleted ?? 0),
      pinnedMemories: Number(row?.pinned ?? 0),
      tagCount: tagsCount,
      totalTokens: Number(tokRow?.total_tokens ?? 0),
    };
  }

  recordHits(ids: string[], now: number = Date.now()): void {
    if (!ids.length) return;
    const stmt = this.getStatement(
      "UPDATE ai_memories SET hit_count = hit_count + 1, last_accessed_at = ? WHERE id = ?"
    );
    this.runInTransaction(() => {
      for (const id of ids) {
        stmt.run(now, id);
      }
    });
  }

  renameTag(scope: string, oldTag: string, newTag: string): number {
    if (oldTag === newTag) return 0;
    return this.runInTransaction(() => {
      const existingRows = this.getStatement(
        "SELECT memory_id, created_at FROM ai_memory_tags WHERE scope = ? AND tag = ?"
      ).all(scope, oldTag) as Array<{ memory_id: string; created_at: number }>;

      if (existingRows.length === 0) return 0;

      const insert = this.getStatement(
        "INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)"
      );
      for (const r of existingRows) {
        insert.run(r.memory_id, scope, newTag, r.created_at);
      }

      this.getStatement("DELETE FROM ai_memory_tags WHERE scope = ? AND tag = ?").run(scope, oldTag);
      this.invalidateIdfCache();
      return existingRows.length;
    });
  }

  mergeTags(scope: string, sourceTags: string[], targetTag: string): number {
    const sources = Array.from(new Set(sourceTags)).filter((t) => t && t !== targetTag);
    if (sources.length === 0) return 0;

    return this.runInTransaction(() => {
      const affected = new Set<string>();
      const insert = this.getStatement(
        "INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)"
      );
      const select = this.getStatement(
        "SELECT memory_id, created_at FROM ai_memory_tags WHERE scope = ? AND tag = ?"
      );
      const del = this.getStatement(
        "DELETE FROM ai_memory_tags WHERE scope = ? AND tag = ?"
      );

      for (const src of sources) {
        const rows = select.all(scope, src) as Array<{ memory_id: string; created_at: number }>;
        for (const r of rows) {
          insert.run(r.memory_id, scope, targetTag, r.created_at);
          affected.add(r.memory_id);
        }
        del.run(scope, src);
      }

      this.invalidateIdfCache();
      return affected.size;
    });
  }

  clearTag(scope: string, tag: string, hardDelete: boolean = false): number {
    return this.runInTransaction(() => {
      const rows = this.getStatement(`
        SELECT m.id FROM ai_memories m
        JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
        WHERE t.scope = ? AND t.tag = ?
      `).all(scope, tag) as Array<{ id: string }>;

      if (rows.length === 0) return 0;

      const countTagsStmt = this.getStatement(
        "SELECT COUNT(*) AS cnt FROM ai_memory_tags WHERE memory_id = ? AND scope = ?"
      );
      const delTagLink = this.getStatement(
        "DELETE FROM ai_memory_tags WHERE memory_id = ? AND scope = ? AND tag = ?"
      );

      let affected = 0;
      for (const { id } of rows) {
        const cntRow = countTagsStmt.get(id, scope) as { cnt?: number };
        const tagCount = Number(cntRow?.cnt ?? 0);

        if (tagCount > 1) {
          // Only detach this tag; keep memory alive for its other tags in the same scope
          delTagLink.run(id, scope, tag);
          affected++;
        } else if (hardDelete) {
          if (this.hasFTS5) {
            try {
              this.getStatement("DELETE FROM ai_memories_fts WHERE memory_id = ?").run(id);
            } catch {
              // ignore
            }
          }
          this.getStatement("DELETE FROM ai_memories WHERE id = ?").run(id);
          affected++;
        } else {
          this.getStatement("UPDATE ai_memories SET status = 'deleted', updated_at = ? WHERE id = ?").run(
            Date.now(),
            id
          );
          if (this.hasFTS5) {
            try {
              this.getStatement("DELETE FROM ai_memories_fts WHERE memory_id = ?").run(id);
            } catch {
              // ignore
            }
          }
          affected++;
        }
      }

      this.invalidateIdfCache();
      return affected;
    });
  }

  pruneTag(scope: string, tag: string, maxEntries: number): MemoryPruneResult {
    const safeMax = Math.max(0, maxEntries);
    const archivedIds: string[] = [];

    this.runInTransaction(() => {
      const totalRow = this.getStatement(`
        SELECT COUNT(DISTINCT m.id) AS cnt
        FROM ai_memories m
        JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
        WHERE m.scope = ? AND t.tag = ? AND m.status = 'active'
      `).get(scope, tag) as { cnt?: number } | undefined;

      const totalActive = Number(totalRow?.cnt ?? 0);
      const excess = totalActive - safeMax;
      if (excess <= 0) return;

      // Never prune pinned memories; evict lowest importance/hits/recency first
      const candidates = this.getStatement(`
        SELECT m.id
        FROM ai_memories m
        JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
        WHERE m.scope = ? AND t.tag = ? AND m.status = 'active' AND m.pinned = 0
        GROUP BY m.id
        ORDER BY m.importance ASC, m.hit_count ASC, COALESCE(m.last_accessed_at, m.updated_at, m.created_at) ASC
        LIMIT ?
      `).all(scope, tag, excess) as Array<{ id: string }>;

      const now = Date.now();
      const updateStmt = this.getStatement(
        "UPDATE ai_memories SET status = 'archived', updated_at = ? WHERE id = ?"
      );
      const delFts = this.hasFTS5
        ? this.getStatement("DELETE FROM ai_memories_fts WHERE memory_id = ?")
        : null;
      const eventStmt = this.getStatement(
        "INSERT INTO ai_memory_events (memory_id, scope, action, detail, created_at) VALUES (?, ?, 'prune', ?, ?)"
      );

      for (const { id } of candidates) {
        updateStmt.run(now, id);
        if (delFts) {
          try {
            delFts.run(id);
          } catch {
            // ignore
          }
        }
        eventStmt.run(id, scope, `Auto-pruned tag "${tag}" exceeding maxEntries=${safeMax}`, now);
        archivedIds.push(id);
      }
    });

    if (archivedIds.length > 0) this.invalidateIdfCache();
    return { archivedIds };
  }

  logEvent(memoryId: string, scope: string, action: MemoryEventAction, detail?: string): void {
    this.getStatement(
      "INSERT INTO ai_memory_events (memory_id, scope, action, detail, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(memoryId, scope, action, detail ?? null, Date.now());
  }

  getEvents(memoryId: string): MemoryEvent[] {
    const rows = this.getStatement(`
      SELECT id, memory_id, scope, action, detail, created_at
      FROM ai_memory_events
      WHERE memory_id = ?
      ORDER BY created_at DESC, id DESC
    `).all(memoryId) as Array<{
      id: number;
      memory_id: string;
      scope: string;
      action: string;
      detail: string | null;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      memoryId: r.memory_id,
      scope: r.scope,
      action: r.action as MemoryEventAction,
      detail: r.detail ?? undefined,
      createdAt: r.created_at,
    }));
  }

  rebuildFTS(): void {
    if (!this.hasFTS5) return;

    this.runInTransaction(() => {
      this.db.exec("DELETE FROM ai_memories_fts;");
      const rows = this.db
        .prepare("SELECT id, scope, summary, keywords_json FROM ai_memories WHERE status = 'active'")
        .all() as Array<{ id: string; scope: string; summary: string; keywords_json: string }>;

      const insertFts = this.getStatement(
        "INSERT INTO ai_memories_fts (summary, keywords_text, memory_id, scope) VALUES (?, ?, ?, ?)"
      );

      for (const r of rows) {
        let keywords: string[] = [];
        try {
          const parsed = JSON.parse(r.keywords_json);
          if (Array.isArray(parsed)) keywords = parsed;
        } catch {
          keywords = [];
        }
        insertFts.run(r.summary, buildFtsKeywordsText(r.summary, keywords), r.id, r.scope);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    if (this.ownsConnection) {
      this.db.close();
    }
  }
}
