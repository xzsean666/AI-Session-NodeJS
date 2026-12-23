import type {
  KbDocumentWriteInput,
  KbSourceInfo,
  KbSourceWriteInput,
  KnowledgeDocumentRecord,
  KnowledgeStats,
  ScopedTagRef,
  ScoredKnowledgeChunk,
  TagDocumentWriteInput,
  TagSourceInfo,
  TagSourceWriteInput,
} from "../types/knowledge.js";
import type { IKnowledgeStore } from "./knowledge-store-interface.js";
import {
  deleteKb,
  deleteKbDocument,
  getKbChunks,
  getKbDocument,
  getKbOutline,
  getKbSource,
  listKbDocuments,
  listKbSources,
  searchKbChunks,
  upsertKbDocument,
  upsertKbSource,
} from "./sqlite-knowledge-kb.js";
import {
  getKnowledgeStats,
  initKnowledgeSchema,
  type KnowledgeStoreContext,
} from "./sqlite-knowledge-schema.js";
import {
  deleteTagDocument,
  deleteTagSource,
  getTagChunks,
  getTagDocument,
  getTagOutline,
  getTagSource,
  listTagDocuments,
  listTagSources,
  searchTagChunks,
  upsertTagDocument,
  upsertTagSource,
} from "./sqlite-knowledge-tag.js";
import {
  MAX_CACHED_STATEMENTS,
  openSQLiteDatabase,
  optimizeSQLite,
  runInTransaction,
  StatementCache,
  type SQLiteFtsTokenizer,
} from "./sqlite-utils.js";

export interface SQLiteKnowledgeStoreOptions {
  /** Shared `DatabaseSync` instance (e.g. from `SQLiteStorage.getRawDatabase()`). */
  db?: any;
  /** Standalone SQLite database file path (used when `db` is not supplied). */
  dbPath?: string;
  /** Whether `close()` should close the underlying database handle. */
  ownsConnection?: boolean;
  /**
   * Optional FTS5 tokenizer (`"unicode61"` default, or `"trigram"` for CJK/code substring matching).
   * Applied when initializing new FTS5 virtual tables.
   */
  tokenizer?: SQLiteFtsTokenizer;
}

/**
 * Production SQLite persistence engine for the unified dual-pool knowledge subsystem.
 *
 * Uses physically separate tables and FTS5 virtual tables for complete isolation:
 * - Application KB pool: `ai_kb_sources`, `ai_kb_docs`, `ai_kb_chunks`, `ai_kb_fts`
 * - Scoped Tag KB pool: `ai_tag_kb_sources`, `ai_tag_kb_docs`, `ai_tag_kb_doc_tags`,
 *   `ai_tag_kb_chunks`, `ai_tag_kb_chunk_tags`, `ai_tag_kb_fts`
 *
 * Every read and search query enforces an explicit whitelist (`kbIds` or `(scope, tag)` pairs).
 */
export class SQLiteKnowledgeStore implements IKnowledgeStore {
  public readonly dbPath?: string;
  private readonly db: any;
  private readonly ownsConnection: boolean;
  private readonly stmtCache: StatementCache;
  private readonly tokenizerOption?: SQLiteFtsTokenizer;
  private ftsTokenizer: SQLiteFtsTokenizer = "unicode61";
  private hasKbFTS5 = false;
  private hasTagFTS5 = false;
  private initialized = false;
  private closed = false;

  constructor(options: SQLiteKnowledgeStoreOptions = {}) {
    this.tokenizerOption = options.tokenizer;
    if (options.db) {
      this.db = options.db;
      this.ownsConnection = options.ownsConnection ?? false;
    } else {
      this.dbPath = options.dbPath ?? "./data/ai-session.db";
      this.ownsConnection = options.ownsConnection ?? true;
      this.db = openSQLiteDatabase(
        this.dbPath,
        `Failed to initialize SQLite knowledge database at ${this.dbPath}`
      );
    }

    this.stmtCache = new StatementCache(this.db, MAX_CACHED_STATEMENTS);
    this.init();
  }

  private getContext(): KnowledgeStoreContext {
    return {
      db: this.db,
      getStatement: (sql: string) => this.stmtCache.get(sql),
      runInTransaction: <T>(fn: () => T) => runInTransaction(this.db, fn),
      hasKbFTS5: this.hasKbFTS5,
      hasTagFTS5: this.hasTagFTS5,
      ftsTokenizer: this.ftsTokenizer,
    };
  }

  init(): void {
    if (this.initialized) return;
    const { hasKbFTS5, hasTagFTS5, ftsTokenizer } = initKnowledgeSchema(
      this.db,
      this.ownsConnection,
      this.tokenizerOption
    );
    this.hasKbFTS5 = hasKbFTS5;
    this.hasTagFTS5 = hasTagFTS5;
    this.ftsTokenizer = ftsTokenizer;
    this.initialized = true;
  }

  /**
   * Rebuilds external-content FTS5 indices from base chunk tables.
   */
  rebuildFTS(): void {
    runInTransaction(this.db, () => {
      if (this.hasKbFTS5) {
        this.db.exec("INSERT INTO ai_kb_fts(ai_kb_fts) VALUES('rebuild');");
      }
      if (this.hasTagFTS5) {
        this.db.exec("INSERT INTO ai_tag_kb_fts(ai_tag_kb_fts) VALUES('rebuild');");
      }
    });
  }

  /**
   * Runs `PRAGMA optimize;` to refresh query planner statistics.
   */
  optimize(): void {
    optimizeSQLite(this.db);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmtCache.clear();
    if (this.ownsConnection) {
      this.db.close();
    }
  }

  // =========================================================================
  // Pool 1: Application KB Pool (`ai_kb_*`)
  // =========================================================================

  upsertKbSource(input: KbSourceWriteInput): void {
    upsertKbSource(this.getContext(), input);
  }

  getKbSource(kbId: string): KbSourceInfo | null {
    return getKbSource(this.getContext(), kbId);
  }

  listKbSources(kbIds?: string[]): KbSourceInfo[] {
    return listKbSources(this.getContext(), kbIds);
  }

  deleteKb(kbId: string): boolean {
    return deleteKb(this.getContext(), kbId);
  }

  upsertKbDocument(input: KbDocumentWriteInput): void {
    upsertKbDocument(this.getContext(), input);
  }

  getKbDocument(kbId: string, docId: string): KnowledgeDocumentRecord | null {
    return getKbDocument(this.getContext(), kbId, docId);
  }

  listKbDocuments(kbId: string): KnowledgeDocumentRecord[] {
    return listKbDocuments(this.getContext(), kbId);
  }

  deleteKbDocument(kbId: string, docId: string): boolean {
    return deleteKbDocument(this.getContext(), kbId, docId);
  }

  searchKbChunks(options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[] {
    return searchKbChunks(this.getContext(), options);
  }

  getKbChunks(kbIds: string[], limit: number): ScoredKnowledgeChunk[] {
    return getKbChunks(this.getContext(), kbIds, limit);
  }

  getKbOutline(
    kbIds: string[],
    limit: number = 100
  ): Array<{ sourceId: string; docId: string; heading: string }> {
    return getKbOutline(this.getContext(), kbIds, limit);
  }

  // =========================================================================
  // Pool 2: Multi-Tenant Scoped Tag Pool (`ai_tag_kb_*`)
  // =========================================================================

  upsertTagSource(input: TagSourceWriteInput): void {
    upsertTagSource(this.getContext(), input);
  }

  getTagSource(scope: string, tag: string): TagSourceInfo | null {
    return getTagSource(this.getContext(), scope, tag);
  }

  listTagSources(tags: ScopedTagRef[]): TagSourceInfo[] {
    return listTagSources(this.getContext(), tags);
  }

  deleteTagSource(scope: string, tag: string): boolean {
    return deleteTagSource(this.getContext(), scope, tag);
  }

  upsertTagDocument(input: TagDocumentWriteInput): void {
    upsertTagDocument(this.getContext(), input);
  }

  getTagDocument(scope: string, docId: string): KnowledgeDocumentRecord | null {
    return getTagDocument(this.getContext(), scope, docId);
  }

  listTagDocuments(tags: ScopedTagRef[]): KnowledgeDocumentRecord[] {
    return listTagDocuments(this.getContext(), tags);
  }

  deleteTagDocument(scope: string, docId: string, tags?: string[]): boolean {
    return deleteTagDocument(this.getContext(), scope, docId, tags);
  }

  searchTagChunks(options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[] {
    return searchTagChunks(this.getContext(), options);
  }

  getTagChunks(tags: ScopedTagRef[], limit: number): ScoredKnowledgeChunk[] {
    return getTagChunks(this.getContext(), tags, limit);
  }

  getTagOutline(
    tags: ScopedTagRef[],
    limit: number = 100
  ): Array<{ sourceId: string; docId: string; heading: string }> {
    return getTagOutline(this.getContext(), tags, limit);
  }

  getStats(): KnowledgeStats {
    return getKnowledgeStats(this.getContext());
  }
}
