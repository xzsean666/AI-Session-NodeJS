import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { StorageError } from "../types/errors.js";
import type {
  KbDocumentWriteInput,
  KbSourceInfo,
  KbSourceWriteInput,
  KnowledgeDocumentRecord,
  KnowledgeMode,
  KnowledgeStats,
  ScopedTagRef,
  ScoredKnowledgeChunk,
  TagDocumentWriteInput,
  TagSourceInfo,
  TagSourceWriteInput,
} from "../types/knowledge.js";
import { extractKnowledgeQueryTerms, scoreChunksLexically } from "../knowledge/query-utils.js";
import type { IKnowledgeStore } from "./knowledge-store-interface.js";

const KNOWLEDGE_SCHEMA_VERSION = 1;

function loadDatabaseSyncClass(): any {
  try {
    const entryPath =
      typeof __filename !== "undefined" ? __filename : path.join(process.cwd(), "package.json");
    const req = createRequire(entryPath);
    const mod = req("node:sqlite");
    return mod.DatabaseSync;
  } catch (err: unknown) {
    throw new StorageError(
      "Failed to load built-in node:sqlite module (requires Node.js >= 22.5.0)",
      { cause: err }
    );
  }
}

function buildFtsMatchQuery(rawQuery: string): string | null {
  const cleaned = rawQuery.replace(/["'^*()\-:+{}[\]]/g, " ").trim();
  if (!cleaned) return null;

  const rawWords = cleaned
    .split(/[\s,，.。!！?？;；:：、/\\]+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length > 0 && !/^(and|or|not|near)$/i.test(w));

  const termSet = new Set<string>(rawWords);
  for (const t of extractKnowledgeQueryTerms(cleaned)) {
    if (t.length >= 2 && !/^(and|or|not|near)$/i.test(t)) {
      termSet.add(t);
    }
    if (termSet.size >= 20) break;
  }

  const words = Array.from(termSet).slice(0, 20);
  if (words.length === 0) return null;
  return words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" OR ");
}

function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface SQLiteKnowledgeStoreOptions {
  /** Shared `DatabaseSync` instance (e.g. from `SQLiteStorage.getRawDatabase()`). */
  db?: any;
  /** Standalone SQLite database file path (used when `db` is not supplied). */
  dbPath?: string;
  /** Whether `close()` should close the underlying database handle. */
  ownsConnection?: boolean;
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
  private readonly statements = new Map<string, any>();
  private hasKbFTS5 = false;
  private hasTagFTS5 = false;
  private initialized = false;
  private closed = false;

  constructor(options: SQLiteKnowledgeStoreOptions = {}) {
    if (options.db) {
      this.db = options.db;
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
      try {
        const DatabaseSync = loadDatabaseSyncClass();
        this.db = new DatabaseSync(this.dbPath);
      } catch (err: unknown) {
        throw new StorageError(
          `Failed to initialize SQLite knowledge database at ${this.dbPath}`,
          { cause: err }
        );
      }
    }

    this.init();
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
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
  }

  init(): void {
    if (this.initialized) return;

    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
    } catch {
      // ignore unsupported pragmas
    }

    // -----------------------------------------------------------------------
    // Pool 1: Application-level named knowledge bases (`ai_kb_*`)
    // -----------------------------------------------------------------------
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_kb_sources (
        kb_id TEXT PRIMARY KEY,
        title TEXT,
        description TEXT,
        mode TEXT NOT NULL DEFAULT 'rag',
        source_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_kb_docs (
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT,
        content_hash TEXT NOT NULL,
        mtime INTEGER,
        size INTEGER,
        tokens INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kb_id, doc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_kb_docs_kb ON ai_kb_docs(kb_id);

      CREATE TABLE IF NOT EXISTS ai_kb_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        heading TEXT NOT NULL,
        content TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ai_kb_chunks_kb_doc ON ai_kb_chunks(kb_id, doc_id);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_kb_fts USING fts5(
          heading,
          content,
          kb_id UNINDEXED,
          doc_id UNINDEXED
        );
      `);
      this.hasKbFTS5 = true;
    } catch {
      this.hasKbFTS5 = false;
    }

    // -----------------------------------------------------------------------
    // Pool 2: Multi-tenant scoped-tag knowledge bases (`ai_tag_kb_*`)
    // -----------------------------------------------------------------------
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_tag_kb_sources (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        title TEXT,
        description TEXT,
        mode TEXT NOT NULL DEFAULT 'rag',
        source_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_sources_scope ON ai_tag_kb_sources(scope);

      CREATE TABLE IF NOT EXISTS ai_tag_kb_docs (
        scope TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT,
        content_hash TEXT NOT NULL,
        mtime INTEGER,
        size INTEGER,
        tokens INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, doc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_docs_scope ON ai_tag_kb_docs(scope);

      CREATE TABLE IF NOT EXISTS ai_tag_kb_doc_tags (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        PRIMARY KEY (scope, tag, doc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_doc_tags_doc ON ai_tag_kb_doc_tags(scope, doc_id);

      CREATE TABLE IF NOT EXISTS ai_tag_kb_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        heading TEXT NOT NULL,
        content TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_chunks_scope_doc ON ai_tag_kb_chunks(scope, doc_id);

      CREATE TABLE IF NOT EXISTS ai_tag_kb_chunk_tags (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        chunk_id INTEGER NOT NULL,
        PRIMARY KEY (scope, tag, chunk_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_chunk_tags_chunk ON ai_tag_kb_chunk_tags(chunk_id);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_tag_kb_fts USING fts5(
          heading,
          content,
          scope UNINDEXED,
          doc_id UNINDEXED
        );
      `);
      this.hasTagFTS5 = true;
    } catch {
      this.hasTagFTS5 = false;
    }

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
         VALUES ('knowledge_storage', ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           version = MAX(ai_schema_migrations.version, excluded.version),
           applied_at = excluded.applied_at`
      )
      .run(KNOWLEDGE_SCHEMA_VERSION, Date.now());

    this.initialized = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    if (this.ownsConnection) {
      this.db.close();
    }
  }

  // =========================================================================
  // Pool 1: Application KB Pool (`ai_kb_*`)
  // =========================================================================

  upsertKbSource(input: KbSourceWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    this.getStatement(`
      INSERT INTO ai_kb_sources (kb_id, title, description, mode, source_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kb_id) DO UPDATE SET
        title = COALESCE(excluded.title, ai_kb_sources.title),
        description = COALESCE(excluded.description, ai_kb_sources.description),
        mode = excluded.mode,
        source_path = COALESCE(excluded.source_path, ai_kb_sources.source_path),
        updated_at = excluded.updated_at
    `).run(
      input.id,
      input.title ?? null,
      input.description ?? null,
      input.mode,
      input.sourcePath ?? null,
      now,
      now
    );
  }

  getKbSource(kbId: string): KbSourceInfo | null {
    const row = this.getStatement(`
      SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
             (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
             (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
      FROM ai_kb_sources s
      WHERE s.kb_id = ?
    `).get(kbId) as
      | {
          kb_id: string;
          title: string | null;
          description: string | null;
          mode: string;
          source_path: string | null;
          updated_at: number;
          doc_count: number;
          chunk_count: number;
        }
      | undefined;

    if (!row) return null;
    return {
      pool: "kb",
      id: row.kb_id,
      title: row.title ?? undefined,
      description: row.description ?? undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ?? undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  listKbSources(kbIds?: string[]): KbSourceInfo[] {
    if (kbIds && kbIds.length === 0) return [];
    let rows: Array<{
      kb_id: string;
      title: string | null;
      description: string | null;
      mode: string;
      source_path: string | null;
      updated_at: number;
      doc_count: number;
      chunk_count: number;
    }>;

    if (kbIds && kbIds.length > 0) {
      const placeholders = kbIds.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
                  (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
                  (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
           FROM ai_kb_sources s
           WHERE s.kb_id IN (${placeholders})
           ORDER BY s.kb_id ASC`
        )
        .all(...kbIds);
    } else {
      rows = this.getStatement(`
        SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
               (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
               (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
        FROM ai_kb_sources s
        ORDER BY s.kb_id ASC
      `).all();
    }

    return rows.map((row) => ({
      pool: "kb",
      id: row.kb_id,
      title: row.title ?? undefined,
      description: row.description ?? undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ?? undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    }));
  }

  deleteKb(kbId: string): boolean {
    return this.runInTransaction(() => {
      if (this.hasKbFTS5) {
        this.getStatement(`DELETE FROM ai_kb_fts WHERE kb_id = ?`).run(kbId);
      }
      this.getStatement(`DELETE FROM ai_kb_chunks WHERE kb_id = ?`).run(kbId);
      this.getStatement(`DELETE FROM ai_kb_docs WHERE kb_id = ?`).run(kbId);
      const res = this.getStatement(`DELETE FROM ai_kb_sources WHERE kb_id = ?`).run(kbId);
      return Number(res.changes ?? 0) > 0;
    });
  }

  upsertKbDocument(input: KbDocumentWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    this.runInTransaction(() => {
      this.getStatement(`
        INSERT INTO ai_kb_sources (kb_id, mode, created_at, updated_at)
        VALUES (?, 'rag', ?, ?)
        ON CONFLICT(kb_id) DO NOTHING
      `).run(input.kbId, now, now);

      this.getStatement(`
        INSERT INTO ai_kb_docs (kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kb_id, doc_id) DO UPDATE SET
          title = excluded.title,
          content_hash = excluded.content_hash,
          mtime = excluded.mtime,
          size = excluded.size,
          tokens = excluded.tokens,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at
      `).run(
        input.kbId,
        input.docId,
        input.title ?? null,
        input.contentHash,
        input.mtime ?? null,
        input.size ?? null,
        input.tokens,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now
      );

      this.deleteKbChunksInternal(input.kbId, input.docId);

      const insertChunk = this.getStatement(`
        INSERT INTO ai_kb_chunks (kb_id, doc_id, heading, content, tokens)
        VALUES (?, ?, ?, ?, ?)
      `);
      const insertFts = this.hasKbFTS5
        ? this.getStatement(`
            INSERT INTO ai_kb_fts (rowid, heading, content, kb_id, doc_id)
            VALUES (?, ?, ?, ?, ?)
          `)
        : null;

      for (const chunk of input.chunks) {
        const info = insertChunk.run(
          input.kbId,
          input.docId,
          chunk.heading,
          chunk.content,
          chunk.tokens
        );
        if (insertFts) {
          insertFts.run(info.lastInsertRowid, chunk.heading, chunk.content, input.kbId, input.docId);
        }
      }

      this.getStatement(`UPDATE ai_kb_sources SET updated_at = ? WHERE kb_id = ?`).run(
        now,
        input.kbId
      );
    });
  }

  private deleteKbChunksInternal(kbId: string, docId: string): void {
    if (this.hasKbFTS5) {
      this.getStatement(`
        DELETE FROM ai_kb_fts
        WHERE rowid IN (SELECT id FROM ai_kb_chunks WHERE kb_id = ? AND doc_id = ?)
      `).run(kbId, docId);
    }
    this.getStatement(`DELETE FROM ai_kb_chunks WHERE kb_id = ? AND doc_id = ?`).run(kbId, docId);
  }

  getKbDocument(kbId: string, docId: string): KnowledgeDocumentRecord | null {
    const row = this.getStatement(`
      SELECT kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at
      FROM ai_kb_docs
      WHERE kb_id = ? AND doc_id = ?
    `).get(kbId, docId) as
      | {
          kb_id: string;
          doc_id: string;
          title: string | null;
          content_hash: string;
          mtime: number | null;
          size: number | null;
          tokens: number;
          metadata_json: string | null;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      pool: "kb",
      sourceId: row.kb_id,
      docId: row.doc_id,
      title: row.title ?? undefined,
      contentHash: row.content_hash,
      mtime: row.mtime ?? undefined,
      size: row.size ?? undefined,
      tokens: Number(row.tokens),
      metadata: safeParseJsonObject(row.metadata_json),
      updatedAt: Number(row.updated_at),
    };
  }

  listKbDocuments(kbId: string): KnowledgeDocumentRecord[] {
    const rows = this.getStatement(`
      SELECT kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at
      FROM ai_kb_docs
      WHERE kb_id = ?
      ORDER BY doc_id ASC
    `).all(kbId) as Array<{
      kb_id: string;
      doc_id: string;
      title: string | null;
      content_hash: string;
      mtime: number | null;
      size: number | null;
      tokens: number;
      metadata_json: string | null;
      updated_at: number;
    }>;

    return rows.map((row) => ({
      pool: "kb",
      sourceId: row.kb_id,
      docId: row.doc_id,
      title: row.title ?? undefined,
      contentHash: row.content_hash,
      mtime: row.mtime ?? undefined,
      size: row.size ?? undefined,
      tokens: Number(row.tokens),
      metadata: safeParseJsonObject(row.metadata_json),
      updatedAt: Number(row.updated_at),
    }));
  }

  deleteKbDocument(kbId: string, docId: string): boolean {
    return this.runInTransaction(() => {
      this.deleteKbChunksInternal(kbId, docId);
      const res = this.getStatement(`DELETE FROM ai_kb_docs WHERE kb_id = ? AND doc_id = ?`).run(
        kbId,
        docId
      );
      return Number(res.changes ?? 0) > 0;
    });
  }

  searchKbChunks(options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[] {
    const { kbIds, query, limit, fallbackOnNoMatch } = options;
    if (kbIds.length === 0 || limit <= 0) return [];

    const trimmed = query.trim();
    if (!trimmed) {
      return this.getKbChunks(kbIds, limit);
    }

    const placeholders = kbIds.map(() => "?").join(", ");

    // 1. FTS5 BM25 ranked search (strictly scoped by kb_id IN (...))
    if (this.hasKbFTS5) {
      const ftsQuery = buildFtsMatchQuery(trimmed);
      if (ftsQuery) {
        try {
          const rows = this.db
            .prepare(
              `SELECT c.id, c.kb_id, c.doc_id, c.heading, c.content, c.tokens, bm25(ai_kb_fts) AS rank
               FROM ai_kb_fts f
               JOIN ai_kb_chunks c ON c.id = f.rowid
               WHERE ai_kb_fts MATCH ? AND c.kb_id IN (${placeholders})
               ORDER BY rank ASC
               LIMIT ?`
            )
            .all(ftsQuery, ...kbIds, limit) as Array<{
            id: number;
            kb_id: string;
            doc_id: string;
            heading: string;
            content: string;
            tokens: number;
            rank: number;
          }>;

          if (rows.length > 0) {
            return rows.map((r) => ({
              id: r.id,
              pool: "kb",
              sourceId: r.kb_id,
              docId: r.doc_id,
              heading: r.heading,
              content: r.content,
              tokens: Number(r.tokens),
              score: Math.abs(Number(r.rank ?? 0)) + 1,
              matchedBy: ["fts"],
            }));
          }
        } catch {
          // Fall through to lexical fallback
        }
      }
    }

    // 2. Lexical LIKE / CJK n-gram fallback (strictly scoped by kb_id IN (...))
    const terms = extractKnowledgeQueryTerms(trimmed).slice(0, 12);
    if (terms.length > 0) {
      const likeConds = terms.map(() => "(c.heading LIKE ? OR c.content LIKE ?)").join(" OR ");
      const likeParams: string[] = [];
      for (const term of terms) {
        const pat = `%${term}%`;
        likeParams.push(pat, pat);
      }

      const rows = this.db
        .prepare(
          `SELECT c.id, c.kb_id, c.doc_id, c.heading, c.content, c.tokens
           FROM ai_kb_chunks c
           WHERE (${likeConds}) AND c.kb_id IN (${placeholders})
           LIMIT ?`
        )
        .all(...likeParams, ...kbIds, limit * 4) as Array<{
        id: number;
        kb_id: string;
        doc_id: string;
        heading: string;
        content: string;
        tokens: number;
      }>;

      if (rows.length > 0) {
        return scoreChunksLexically(
          rows.map((r) => ({
            id: r.id,
            pool: "kb",
            sourceId: r.kb_id,
            docId: r.doc_id,
            heading: r.heading,
            content: r.content,
            tokens: Number(r.tokens),
          })),
          trimmed,
          limit,
          { fallbackOnNoMatch: false }
        );
      }
    }

    return fallbackOnNoMatch ? this.getKbChunks(kbIds, limit) : [];
  }

  getKbChunks(kbIds: string[], limit: number): ScoredKnowledgeChunk[] {
    if (kbIds.length === 0 || limit <= 0) return [];
    const placeholders = kbIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, kb_id, doc_id, heading, content, tokens
         FROM ai_kb_chunks
         WHERE kb_id IN (${placeholders})
         ORDER BY kb_id ASC, doc_id ASC, id ASC
         LIMIT ?`
      )
      .all(...kbIds, limit) as Array<{
      id: number;
      kb_id: string;
      doc_id: string;
      heading: string;
      content: string;
      tokens: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      pool: "kb",
      sourceId: r.kb_id,
      docId: r.doc_id,
      heading: r.heading,
      content: r.content,
      tokens: Number(r.tokens),
      score: 1,
      matchedBy: ["direct"],
    }));
  }

  getKbOutline(
    kbIds: string[],
    limit: number = 100
  ): Array<{ sourceId: string; docId: string; heading: string }> {
    if (kbIds.length === 0 || limit <= 0) return [];
    const placeholders = kbIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT kb_id, doc_id, heading
         FROM ai_kb_chunks
         WHERE kb_id IN (${placeholders})
         ORDER BY kb_id ASC, doc_id ASC, id ASC
         LIMIT ?`
      )
      .all(...kbIds, limit) as Array<{ kb_id: string; doc_id: string; heading: string }>;

    return rows.map((r) => ({ sourceId: r.kb_id, docId: r.doc_id, heading: r.heading }));
  }

  // =========================================================================
  // Pool 2: Multi-Tenant Scoped Tag Pool (`ai_tag_kb_*`)
  // =========================================================================

  private buildTagPredicate(tags: ScopedTagRef[], alias: string): { sql: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    for (const ref of tags) {
      clauses.push(`(${alias}.scope = ? AND ${alias}.tag = ?)`);
      params.push(ref.scope, ref.tag);
    }
    return { sql: `(${clauses.join(" OR ")})`, params };
  }

  upsertTagSource(input: TagSourceWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    this.getStatement(`
      INSERT INTO ai_tag_kb_sources (scope, tag, title, description, mode, source_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, tag) DO UPDATE SET
        title = COALESCE(excluded.title, ai_tag_kb_sources.title),
        description = COALESCE(excluded.description, ai_tag_kb_sources.description),
        mode = excluded.mode,
        source_path = COALESCE(excluded.source_path, ai_tag_kb_sources.source_path),
        updated_at = excluded.updated_at
    `).run(
      input.scope,
      input.tag,
      input.title ?? null,
      input.description ?? null,
      input.mode,
      input.sourcePath ?? null,
      now,
      now
    );
  }

  getTagSource(scope: string, tag: string): TagSourceInfo | null {
    const row = this.getStatement(`
      SELECT s.scope, s.tag, s.title, s.description, s.mode, s.source_path, s.updated_at,
             (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
             (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
      FROM ai_tag_kb_sources s
      WHERE s.scope = ? AND s.tag = ?
    `).get(scope, tag) as
      | {
          scope: string;
          tag: string;
          title: string | null;
          description: string | null;
          mode: string;
          source_path: string | null;
          updated_at: number;
          doc_count: number;
          chunk_count: number;
        }
      | undefined;

    if (!row) return null;
    return {
      pool: "tag",
      scope: row.scope,
      tag: row.tag,
      canonicalTag: `${row.scope}:${row.tag}`,
      title: row.title ?? undefined,
      description: row.description ?? undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ?? undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  listTagSources(tags: ScopedTagRef[]): TagSourceInfo[] {
    if (tags.length === 0) return [];
    const { sql, params } = this.buildTagPredicate(tags, "s");
    const rows = this.db
      .prepare(
        `SELECT s.scope, s.tag, s.title, s.description, s.mode, s.source_path, s.updated_at,
                (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
                (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
         FROM ai_tag_kb_sources s
         WHERE ${sql}
         ORDER BY s.scope ASC, s.tag ASC`
      )
      .all(...params) as Array<{
      scope: string;
      tag: string;
      title: string | null;
      description: string | null;
      mode: string;
      source_path: string | null;
      updated_at: number;
      doc_count: number;
      chunk_count: number;
    }>;

    return rows.map((row) => ({
      pool: "tag",
      scope: row.scope,
      tag: row.tag,
      canonicalTag: `${row.scope}:${row.tag}`,
      title: row.title ?? undefined,
      description: row.description ?? undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ?? undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    }));
  }

  deleteTagSource(scope: string, tag: string): boolean {
    return this.runInTransaction(() => {
      const affectedDocs = this.getStatement(
        `SELECT doc_id FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ?`
      ).all(scope, tag) as Array<{ doc_id: string }>;

      this.getStatement(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ?`).run(scope, tag);
      this.getStatement(`DELETE FROM ai_tag_kb_chunk_tags WHERE scope = ? AND tag = ?`).run(
        scope,
        tag
      );

      for (const d of affectedDocs) {
        const remaining = this.getStatement(
          `SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`
        ).get(scope, d.doc_id) as { cnt: number };
        if (Number(remaining?.cnt ?? 0) === 0) {
          this.deleteTagChunksInternal(scope, d.doc_id);
          this.getStatement(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`).run(
            scope,
            d.doc_id
          );
        }
      }

      const res = this.getStatement(
        `DELETE FROM ai_tag_kb_sources WHERE scope = ? AND tag = ?`
      ).run(scope, tag);
      return Number(res.changes ?? 0) > 0 || affectedDocs.length > 0;
    });
  }

  upsertTagDocument(input: TagDocumentWriteInput): void {
    const uniqueTags = Array.from(new Set(input.tags));
    if (uniqueTags.length === 0) return;

    const now = input.updatedAt ?? Date.now();
    this.runInTransaction(() => {
      for (const tag of uniqueTags) {
        this.getStatement(`
          INSERT INTO ai_tag_kb_sources (scope, tag, mode, created_at, updated_at)
          VALUES (?, ?, 'rag', ?, ?)
          ON CONFLICT(scope, tag) DO UPDATE SET updated_at = excluded.updated_at
        `).run(input.scope, tag, now, now);
      }

      this.getStatement(`
        INSERT INTO ai_tag_kb_docs (scope, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, doc_id) DO UPDATE SET
          title = excluded.title,
          content_hash = excluded.content_hash,
          mtime = excluded.mtime,
          size = excluded.size,
          tokens = excluded.tokens,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at
      `).run(
        input.scope,
        input.docId,
        input.title ?? null,
        input.contentHash,
        input.mtime ?? null,
        input.size ?? null,
        input.tokens,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now
      );

      this.getStatement(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`).run(
        input.scope,
        input.docId
      );
      const insertDocTag = this.getStatement(`
        INSERT INTO ai_tag_kb_doc_tags (scope, tag, doc_id) VALUES (?, ?, ?)
      `);
      for (const tag of uniqueTags) {
        insertDocTag.run(input.scope, tag, input.docId);
      }

      this.deleteTagChunksInternal(input.scope, input.docId);

      const insertChunk = this.getStatement(`
        INSERT INTO ai_tag_kb_chunks (scope, doc_id, heading, content, tokens)
        VALUES (?, ?, ?, ?, ?)
      `);
      const insertChunkTag = this.getStatement(`
        INSERT INTO ai_tag_kb_chunk_tags (scope, tag, chunk_id) VALUES (?, ?, ?)
      `);
      const insertFts = this.hasTagFTS5
        ? this.getStatement(`
            INSERT INTO ai_tag_kb_fts (rowid, heading, content, scope, doc_id)
            VALUES (?, ?, ?, ?, ?)
          `)
        : null;

      for (const chunk of input.chunks) {
        const info = insertChunk.run(
          input.scope,
          input.docId,
          chunk.heading,
          chunk.content,
          chunk.tokens
        );
        const chunkId = info.lastInsertRowid;
        for (const tag of uniqueTags) {
          insertChunkTag.run(input.scope, tag, chunkId);
        }
        if (insertFts) {
          insertFts.run(chunkId, chunk.heading, chunk.content, input.scope, input.docId);
        }
      }
    });
  }

  private deleteTagChunksInternal(scope: string, docId: string): void {
    this.getStatement(`
      DELETE FROM ai_tag_kb_chunk_tags
      WHERE chunk_id IN (SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?)
    `).run(scope, docId);
    if (this.hasTagFTS5) {
      this.getStatement(`
        DELETE FROM ai_tag_kb_fts
        WHERE rowid IN (SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?)
      `).run(scope, docId);
    }
    this.getStatement(`DELETE FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?`).run(
      scope,
      docId
    );
  }

  getTagDocument(scope: string, docId: string): KnowledgeDocumentRecord | null {
    const row = this.getStatement(`
      SELECT scope, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at
      FROM ai_tag_kb_docs
      WHERE scope = ? AND doc_id = ?
    `).get(scope, docId) as
      | {
          scope: string;
          doc_id: string;
          title: string | null;
          content_hash: string;
          mtime: number | null;
          size: number | null;
          tokens: number;
          metadata_json: string | null;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;
    const tagRows = this.getStatement(
      `SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ? ORDER BY tag ASC`
    ).all(scope, docId) as Array<{ tag: string }>;
    const canonicalTags = tagRows.map((t) => `${row.scope}:${t.tag}`);

    return {
      pool: "tag",
      sourceId: canonicalTags[0] ?? row.scope,
      scope: row.scope,
      tags: canonicalTags,
      docId: row.doc_id,
      title: row.title ?? undefined,
      contentHash: row.content_hash,
      mtime: row.mtime ?? undefined,
      size: row.size ?? undefined,
      tokens: Number(row.tokens),
      metadata: safeParseJsonObject(row.metadata_json),
      updatedAt: Number(row.updated_at),
    };
  }

  listTagDocuments(tags: ScopedTagRef[]): KnowledgeDocumentRecord[] {
    if (tags.length === 0) return [];
    const { sql, params } = this.buildTagPredicate(tags, "dt");
    const rows = this.db
      .prepare(
        `SELECT DISTINCT d.scope, d.doc_id, d.title, d.content_hash, d.mtime, d.size, d.tokens, d.metadata_json, d.updated_at
         FROM ai_tag_kb_docs d
         JOIN ai_tag_kb_doc_tags dt ON dt.scope = d.scope AND dt.doc_id = d.doc_id
         WHERE ${sql}
         ORDER BY d.scope ASC, d.doc_id ASC`
      )
      .all(...params) as Array<{
      scope: string;
      doc_id: string;
      title: string | null;
      content_hash: string;
      mtime: number | null;
      size: number | null;
      tokens: number;
      metadata_json: string | null;
      updated_at: number;
    }>;

    const tagStmt = this.getStatement(
      `SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ? ORDER BY tag ASC`
    );

    return rows.map((row) => {
      const docTags = (tagStmt.all(row.scope, row.doc_id) as Array<{ tag: string }>).map(
        (t) => `${row.scope}:${t.tag}`
      );
      return {
        pool: "tag",
        sourceId: docTags[0] ?? row.scope,
        scope: row.scope,
        tags: docTags,
        docId: row.doc_id,
        title: row.title ?? undefined,
        contentHash: row.content_hash,
        mtime: row.mtime ?? undefined,
        size: row.size ?? undefined,
        tokens: Number(row.tokens),
        metadata: safeParseJsonObject(row.metadata_json),
        updatedAt: Number(row.updated_at),
      };
    });
  }

  deleteTagDocument(scope: string, docId: string, tags?: string[]): boolean {
    return this.runInTransaction(() => {
      if (!tags || tags.length === 0) {
        this.deleteTagChunksInternal(scope, docId);
        this.getStatement(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`).run(
          scope,
          docId
        );
        const res = this.getStatement(
          `DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`
        ).run(scope, docId);
        return Number(res.changes ?? 0) > 0;
      }

      let removed = 0;
      for (const tag of tags) {
        const res = this.getStatement(
          `DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ? AND doc_id = ?`
        ).run(scope, tag, docId);
        removed += Number(res.changes ?? 0);
        this.getStatement(`
          DELETE FROM ai_tag_kb_chunk_tags
          WHERE scope = ? AND tag = ? AND chunk_id IN (
            SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?
          )
        `).run(scope, tag, scope, docId);
      }

      const remaining = this.getStatement(
        `SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`
      ).get(scope, docId) as { cnt: number };

      if (Number(remaining?.cnt ?? 0) === 0 && removed > 0) {
        this.deleteTagChunksInternal(scope, docId);
        this.getStatement(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`).run(
          scope,
          docId
        );
      }

      return removed > 0;
    });
  }

  private hydrateTagChunks(
    rows: Array<{
      id: number;
      scope: string;
      doc_id: string;
      heading: string;
      content: string;
      tokens: number;
      matched_tag: string;
      rank?: number;
    }>,
    matchedBy: Array<"fts" | "keyword" | "vector" | "direct">
  ): ScoredKnowledgeChunk[] {
    return rows.map((r) => {
      const canonical = `${r.scope}:${r.matched_tag}`;
      return {
        id: r.id,
        pool: "tag",
        sourceId: canonical,
        scope: r.scope,
        tags: [canonical],
        docId: r.doc_id,
        heading: r.heading,
        content: r.content,
        tokens: Number(r.tokens),
        score: r.rank !== undefined ? Math.abs(Number(r.rank)) + 1 : 1,
        matchedBy: [...matchedBy],
      };
    });
  }

  searchTagChunks(options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[] {
    const { tags, query, limit, fallbackOnNoMatch } = options;
    if (tags.length === 0 || limit <= 0) return [];

    const trimmed = query.trim();
    if (!trimmed) {
      return this.getTagChunks(tags, limit);
    }

    const { sql: tagPred, params: tagParams } = this.buildTagPredicate(tags, "ct");

    // 1. FTS5 BM25 ranked search strictly scoped to authorized (scope, tag) pairs
    if (this.hasTagFTS5) {
      const ftsQuery = buildFtsMatchQuery(trimmed);
      if (ftsQuery) {
        try {
          const rows = this.db
            .prepare(
              `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                      MIN(ct.tag) AS matched_tag,
                      bm25(ai_tag_kb_fts) AS rank
               FROM ai_tag_kb_fts f
               JOIN ai_tag_kb_chunks c ON c.id = f.rowid
               JOIN ai_tag_kb_chunk_tags ct ON ct.chunk_id = c.id
               WHERE ai_tag_kb_fts MATCH ? AND ${tagPred}
               GROUP BY c.id
               ORDER BY rank ASC
               LIMIT ?`
            )
            .all(ftsQuery, ...tagParams, limit) as Array<{
            id: number;
            scope: string;
            doc_id: string;
            heading: string;
            content: string;
            tokens: number;
            matched_tag: string;
            rank: number;
          }>;

          if (rows.length > 0) {
            return this.hydrateTagChunks(rows, ["fts"]);
          }
        } catch {
          // Fall through to lexical fallback
        }
      }
    }

    // 2. Lexical LIKE / CJK n-gram fallback strictly scoped to authorized (scope, tag) pairs
    const terms = extractKnowledgeQueryTerms(trimmed).slice(0, 12);
    if (terms.length > 0) {
      const likeConds = terms.map(() => "(c.heading LIKE ? OR c.content LIKE ?)").join(" OR ");
      const likeParams: string[] = [];
      for (const term of terms) {
        const pat = `%${term}%`;
        likeParams.push(pat, pat);
      }

      const rows = this.db
        .prepare(
          `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                  MIN(ct.tag) AS matched_tag
           FROM ai_tag_kb_chunks c
           JOIN ai_tag_kb_chunk_tags ct ON ct.chunk_id = c.id
           WHERE (${likeConds}) AND ${tagPred}
           GROUP BY c.id
           LIMIT ?`
        )
        .all(...likeParams, ...tagParams, limit * 4) as Array<{
        id: number;
        scope: string;
        doc_id: string;
        heading: string;
        content: string;
        tokens: number;
        matched_tag: string;
      }>;

      if (rows.length > 0) {
        return scoreChunksLexically(
          rows.map((r) => {
            const canonical = `${r.scope}:${r.matched_tag}`;
            return {
              id: r.id,
              pool: "tag",
              sourceId: canonical,
              scope: r.scope,
              tags: [canonical],
              docId: r.doc_id,
              heading: r.heading,
              content: r.content,
              tokens: Number(r.tokens),
            };
          }),
          trimmed,
          limit,
          { fallbackOnNoMatch: false }
        );
      }
    }

    return fallbackOnNoMatch ? this.getTagChunks(tags, limit) : [];
  }

  getTagChunks(tags: ScopedTagRef[], limit: number): ScoredKnowledgeChunk[] {
    if (tags.length === 0 || limit <= 0) return [];
    const { sql: tagPred, params: tagParams } = this.buildTagPredicate(tags, "ct");
    const rows = this.db
      .prepare(
        `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                MIN(ct.tag) AS matched_tag
         FROM ai_tag_kb_chunks c
         JOIN ai_tag_kb_chunk_tags ct ON ct.chunk_id = c.id
         WHERE ${tagPred}
         GROUP BY c.id
         ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC
         LIMIT ?`
      )
      .all(...tagParams, limit) as Array<{
      id: number;
      scope: string;
      doc_id: string;
      heading: string;
      content: string;
      tokens: number;
      matched_tag: string;
    }>;

    return this.hydrateTagChunks(rows, ["direct"]);
  }

  getTagOutline(
    tags: ScopedTagRef[],
    limit: number = 100
  ): Array<{ sourceId: string; docId: string; heading: string }> {
    if (tags.length === 0 || limit <= 0) return [];
    const { sql: tagPred, params: tagParams } = this.buildTagPredicate(tags, "ct");
    const rows = this.db
      .prepare(
        `SELECT c.scope, c.doc_id, c.heading, MIN(ct.tag) AS matched_tag
         FROM ai_tag_kb_chunks c
         JOIN ai_tag_kb_chunk_tags ct ON ct.chunk_id = c.id
         WHERE ${tagPred}
         GROUP BY c.id
         ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC
         LIMIT ?`
      )
      .all(...tagParams, limit) as Array<{
      scope: string;
      doc_id: string;
      heading: string;
      matched_tag: string;
    }>;

    return rows.map((r) => ({
      sourceId: `${r.scope}:${r.matched_tag}`,
      docId: r.doc_id,
      heading: r.heading,
    }));
  }

  getStats(): KnowledgeStats {
    const kbSources = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_kb_sources`).get() as { cnt: number })?.cnt ?? 0
    );
    const kbDocs = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_kb_docs`).get() as { cnt: number })?.cnt ?? 0
    );
    const kbChunks = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_kb_chunks`).get() as { cnt: number })?.cnt ?? 0
    );
    const tagSources = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_sources`).get() as { cnt: number })?.cnt ?? 0
    );
    const tagDocs = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_docs`).get() as { cnt: number })?.cnt ?? 0
    );
    const tagChunks = Number(
      (this.getStatement(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_chunks`).get() as { cnt: number })?.cnt ?? 0
    );

    return {
      kb: { sources: kbSources, docs: kbDocs, chunks: kbChunks, hasFTS5: this.hasKbFTS5 },
      tag: {
        sources: tagSources,
        docs: tagDocs,
        chunks: tagChunks,
        tags: tagSources,
        hasFTS5: this.hasTagFTS5,
      },
    };
  }
}
