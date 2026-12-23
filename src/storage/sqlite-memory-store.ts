import { randomUUID } from "node:crypto";
import { normalizeKeywords } from "../memory/tag-utils.js";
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
import {
  deleteMemoryFtsById,
  hydrateMemoryRow,
  IdfLruCache,
  initMemorySchema,
  MAX_IDF_CACHE_ENTRIES,
  MAX_IDF_KEYWORDS_PER_ENTRY,
  rebuildMemoryFts,
  syncMemoryFtsRow,
  type MemoryStoreContext,
  type RawMemoryRow,
} from "./sqlite-memory-schema.js";
import {
  getKeywordDocumentFrequencies,
  getMemoryStats,
  listMemories,
  listMemoryTags,
  queryByFTS,
  queryByKeywords,
} from "./sqlite-memory-search.js";
import {
  MAX_CACHED_STATEMENTS,
  openSQLiteDatabase,
  optimizeSQLite,
  runInTransaction,
  StatementCache,
  type SQLiteFtsTokenizer,
} from "./sqlite-utils.js";

export interface SQLiteMemoryStorageOptions {
  /** Shared `DatabaseSync` instance (e.g., from `SQLiteStorage.getRawDatabase()`). */
  db?: any;
  /** Standalone database path (used when `db` is not provided). Defaults to `./data/ai-session.db`. */
  dbPath?: string;
  /** Whether this store owns and should close the DB connection on `close()`. */
  ownsConnection?: boolean;
  /**
   * Optional FTS5 tokenizer (`"unicode61"` default, or `"trigram"` for CJK/code substring matching).
   */
  tokenizer?: SQLiteFtsTokenizer;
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
  private readonly stmtCache: StatementCache;
  private readonly idfCache = new IdfLruCache(MAX_IDF_CACHE_ENTRIES, MAX_IDF_KEYWORDS_PER_ENTRY);
  private readonly tokenizerOption?: SQLiteFtsTokenizer;
  private ftsTokenizer: SQLiteFtsTokenizer = "unicode61";
  private hasFTS5 = false;
  private initialized = false;
  private closed = false;

  constructor(options: SQLiteMemoryStorageOptions = {}) {
    this.tokenizerOption = options.tokenizer;
    if (options.db) {
      this.db = options.db;
      this.dbPath = options.dbPath;
      this.ownsConnection = options.ownsConnection ?? false;
    } else {
      this.dbPath = options.dbPath ?? "./data/ai-session.db";
      this.ownsConnection = options.ownsConnection ?? true;
      this.db = openSQLiteDatabase(
        this.dbPath,
        `Failed to initialize SQLite memory database at ${this.dbPath}`
      );
    }

    this.stmtCache = new StatementCache(this.db, MAX_CACHED_STATEMENTS);
    this.init();
  }

  /**
   * Returns whether SQLite FTS5 is available and active on this connection.
   */
  supportsFTS5(): boolean {
    return this.hasFTS5;
  }

  private getStatement(sql: string): any {
    return this.stmtCache.get(sql);
  }

  private getContext(): MemoryStoreContext {
    return {
      db: this.db,
      getStatement: (sql: string) => this.stmtCache.get(sql),
      hasFTS5: this.hasFTS5,
      ftsTokenizer: this.ftsTokenizer,
      idfCache: this.idfCache,
    };
  }

  private runInTransaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn, "BEGIN IMMEDIATE TRANSACTION;");
  }

  init(): void {
    if (this.initialized) return;
    const { hasFTS5, ftsTokenizer } = initMemorySchema(
      this.db,
      this.ownsConnection,
      this.tokenizerOption
    );
    this.hasFTS5 = hasFTS5;
    this.ftsTokenizer = ftsTokenizer;
    this.initialized = true;
  }

  private syncFtsRow(
    id: string,
    scope: string,
    summary: string,
    keywords: string[],
    status: MemoryStatus
  ): void {
    syncMemoryFtsRow(this.getContext(), id, scope, summary, keywords, status);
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

    this.idfCache.clear();
    return this.getById(id)!;
  }

  getById(id: string): MemoryRecord | null {
    const row = this.getStatement("SELECT * FROM ai_memories WHERE id = ?").get(id) as
      | RawMemoryRow
      | undefined;
    if (!row) return null;
    return hydrateMemoryRow((sql) => this.getStatement(sql), row);
  }

  update(id: string, patch: MemoryRecordPatch): MemoryRecord | null {
    const existing = this.getById(id);
    if (!existing) return null;

    const updatedAt = patch.updatedAt ?? Date.now();
    const summary = patch.summary ?? existing.summary;
    const kind = patch.kind ?? existing.kind;
    const importance =
      patch.importance !== undefined
        ? Math.max(0, Math.min(1, patch.importance))
        : existing.importance;
    const pinned = patch.pinned ?? existing.pinned;
    const status = patch.status ?? existing.status;
    const supersedesId =
      patch.supersedesId !== undefined ? patch.supersedesId : existing.supersedesId;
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

    this.idfCache.clear();
    return this.getById(id);
  }

  delete(id: string, hardDelete: boolean = false): boolean {
    const existing = this.getById(id);
    if (!existing) return false;

    if (hardDelete) {
      this.runInTransaction(() => {
        deleteMemoryFtsById(this.getContext(), id);
        this.getStatement("DELETE FROM ai_memories WHERE id = ?").run(id);
      });
      this.idfCache.clear();
      return true;
    }

    return this.update(id, { status: "deleted" }) !== null;
  }

  findByContentHash(scope: string, contentHash: string): MemoryRecord | null {
    const now = Date.now();
    const row = this.getStatement(`
      SELECT * FROM ai_memories
      WHERE scope = ? AND content_hash = ? AND status = 'active'
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC
      LIMIT 1
    `).get(scope, contentHash, now) as RawMemoryRow | undefined;
    return row ? hydrateMemoryRow((sql) => this.getStatement(sql), row) : null;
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
    return row ? hydrateMemoryRow((sql) => this.getStatement(sql), row) : null;
  }

  queryByKeywords(options: MemoryKeywordQueryOptions): MemoryKeywordQueryHit[] {
    return queryByKeywords(this.getContext(), options);
  }

  queryByFTS(options: MemoryFTSQueryOptions): MemoryFTSQueryHit[] {
    return queryByFTS(this.getContext(), options);
  }

  getKeywordDocumentFrequencies(
    scope: string,
    tags: string[],
    keywords: string[]
  ): KeywordDocFrequencyResult {
    return getKeywordDocumentFrequencies(this.getContext(), scope, tags, keywords);
  }

  list(filter: MemoryListFilter = {}): MemoryRecord[] {
    return listMemories(this.getContext(), filter);
  }

  listTags(scope?: string): MemoryTagSummary[] {
    return listMemoryTags(this.getContext(), scope);
  }

  getStats(scope?: string, tag?: string): MemoryStats {
    return getMemoryStats(this.getContext(), scope, tag);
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
      this.idfCache.clear();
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
      const del = this.getStatement("DELETE FROM ai_memory_tags WHERE scope = ? AND tag = ?");

      for (const src of sources) {
        const rows = select.all(scope, src) as Array<{ memory_id: string; created_at: number }>;
        for (const r of rows) {
          insert.run(r.memory_id, scope, targetTag, r.created_at);
          affected.add(r.memory_id);
        }
        del.run(scope, src);
      }

      this.idfCache.clear();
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
          deleteMemoryFtsById(this.getContext(), id);
          this.getStatement("DELETE FROM ai_memories WHERE id = ?").run(id);
          affected++;
        } else {
          this.getStatement(
            "UPDATE ai_memories SET status = 'deleted', updated_at = ? WHERE id = ?"
          ).run(Date.now(), id);
          deleteMemoryFtsById(this.getContext(), id);
          affected++;
        }
      }

      this.idfCache.clear();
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
      const eventStmt = this.getStatement(
        "INSERT INTO ai_memory_events (memory_id, scope, action, detail, created_at) VALUES (?, ?, 'prune', ?, ?)"
      );

      for (const { id } of candidates) {
        updateStmt.run(now, id);
        deleteMemoryFtsById(this.getContext(), id);
        eventStmt.run(id, scope, `Auto-pruned tag "${tag}" exceeding maxEntries=${safeMax}`, now);
        archivedIds.push(id);
      }
    });

    if (archivedIds.length > 0) this.idfCache.clear();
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

  /**
   * Prunes old `ai_memory_events` audit rows by age and/or total retention cap
   * so the events table cannot grow unbounded over time.
   */
  pruneEvents(options: { olderThanMs?: number; maxEvents?: number } = {}): number {
    return this.runInTransaction(() => {
      let deleted = 0;
      if (options.olderThanMs !== undefined) {
        const info = this.getStatement(
          "DELETE FROM ai_memory_events WHERE created_at < ?"
        ).run(options.olderThanMs) as { changes?: number };
        deleted += Number(info.changes ?? 0);
      }
      if (options.maxEvents !== undefined && Number.isFinite(options.maxEvents)) {
        const keep = Math.max(0, Math.floor(options.maxEvents));
        const info = this.getStatement(`
          DELETE FROM ai_memory_events
          WHERE id NOT IN (
            SELECT id FROM ai_memory_events
            ORDER BY id DESC
            LIMIT ?
          )
        `).run(keep) as { changes?: number };
        deleted += Number(info.changes ?? 0);
      }
      return deleted;
    });
  }

  /**
   * Runs `PRAGMA optimize;` to refresh query planner statistics.
   */
  optimize(): void {
    optimizeSQLite(this.db);
  }

  rebuildFTS(): void {
    rebuildMemoryFts(this.getContext(), (fn) => this.runInTransaction(fn));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmtCache.clear();
    if (this.ownsConnection) {
      this.db.close();
    }
  }
}
