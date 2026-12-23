import { extractKnowledgeQueryTerms, scoreChunksLexically } from "../knowledge/query-utils.js";
import { InvalidRequestError } from "../types/errors.js";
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
import type { D1LikeDatabase, D1LikePreparedStatement } from "./d1-storage.js";
import type { IAsyncKnowledgeStore } from "./knowledge-store-interface.js";

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function buildFtsQuery(rawQuery: string): string | null {
  const cleaned = rawQuery.replace(/["'^*()\-:+{}[\]]/g, " ").trim();
  if (!cleaned) return null;
  const words = new Set<string>(
    cleaned
      .split(/[\s,，.。!！?？;；:：、/\\]+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length >= 2 && !/^(and|or|not|near)$/i.test(w))
  );
  for (const t of extractKnowledgeQueryTerms(cleaned)) {
    if (t.length >= 2 && !/^(and|or|not|near)$/i.test(t)) words.add(t);
    if (words.size >= 20) break;
  }
  const arr = Array.from(words).slice(0, 20);
  return arr.length > 0 ? arr.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" OR ") : null;
}

function parseMeta(raw: string | null | undefined): Record<string, unknown> | undefined {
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

function buildTagPred(tags: ScopedTagRef[], alias: string): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const ref of tags) {
    clauses.push(`(${alias}.scope = ? AND ${alias}.tag = ?)`);
    params.push(ref.scope, ref.tag);
  }
  return { sql: `(${clauses.join(" OR ")})`, params };
}

/**
 * Zero-dependency, runtime-agnostic Cloudflare D1 dual-pool knowledge store (`IAsyncKnowledgeStore`).
 * Physically isolates `ai_kb_*` and `ai_tag_kb_*` with cascading FKs and external-content FTS5 triggers.
 */
export class D1KnowledgeStore implements IAsyncKnowledgeStore {
  private readonly db: D1LikeDatabase;
  private hasKbFTS5 = false;
  private hasTagFTS5 = false;
  private initialized = false;

  constructor(db: D1LikeDatabase) {
    this.db = db;
  }

  private async runStatements(stmts: D1LikePreparedStatement[]): Promise<void> {
    if (stmts.length === 0) return;
    if (typeof this.db.batch === "function") {
      await this.db.batch(stmts);
      return;
    }
    for (const stmt of stmts) await stmt.run();
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    const ddl = [
      `CREATE TABLE IF NOT EXISTS ai_kb_sources (
        kb_id TEXT PRIMARY KEY,
        title TEXT,
        description TEXT,
        mode TEXT NOT NULL DEFAULT 'rag',
        source_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ai_kb_docs (
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT,
        content_hash TEXT NOT NULL,
        mtime INTEGER,
        size INTEGER,
        tokens INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kb_id, doc_id),
        FOREIGN KEY (kb_id) REFERENCES ai_kb_sources(kb_id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS ai_kb_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        heading TEXT NOT NULL,
        content TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (kb_id, doc_id) REFERENCES ai_kb_docs(kb_id, doc_id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ai_kb_chunks_kb_doc ON ai_kb_chunks(kb_id, doc_id)`,
      `CREATE TABLE IF NOT EXISTS ai_tag_kb_sources (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        title TEXT,
        description TEXT,
        mode TEXT NOT NULL DEFAULT 'rag',
        source_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, tag)
      )`,
      `CREATE TABLE IF NOT EXISTS ai_tag_kb_docs (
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
      )`,
      `CREATE TABLE IF NOT EXISTS ai_tag_kb_doc_tags (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        PRIMARY KEY (scope, tag, doc_id),
        FOREIGN KEY (scope, tag) REFERENCES ai_tag_kb_sources(scope, tag) ON DELETE CASCADE,
        FOREIGN KEY (scope, doc_id) REFERENCES ai_tag_kb_docs(scope, doc_id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS ai_tag_kb_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        heading TEXT NOT NULL,
        content TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (scope, doc_id) REFERENCES ai_tag_kb_docs(scope, doc_id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS ai_tag_kb_chunk_tags (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        chunk_id INTEGER NOT NULL,
        PRIMARY KEY (scope, tag, chunk_id),
        FOREIGN KEY (scope, tag) REFERENCES ai_tag_kb_sources(scope, tag) ON DELETE CASCADE,
        FOREIGN KEY (chunk_id) REFERENCES ai_tag_kb_chunks(id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_chunk_tags_chunk ON ai_tag_kb_chunk_tags(chunk_id)`,
    ];

    if (typeof this.db.exec === "function") {
      await this.db.exec(ddl.join(";\n") + ";");
    } else {
      for (const sql of ddl) await this.db.prepare(sql).run();
    }

    try {
      const kbFtsSql = `
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_kb_fts USING fts5(heading, content, content='ai_kb_chunks', content_rowid='id');
        CREATE TRIGGER IF NOT EXISTS ai_kb_chunks_ai AFTER INSERT ON ai_kb_chunks BEGIN
          INSERT INTO ai_kb_fts(rowid, heading, content) VALUES (new.id, new.heading, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS ai_kb_chunks_ad AFTER DELETE ON ai_kb_chunks BEGIN
          INSERT INTO ai_kb_fts(ai_kb_fts, rowid, heading, content) VALUES('delete', old.id, old.heading, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS ai_kb_chunks_au AFTER UPDATE ON ai_kb_chunks BEGIN
          INSERT INTO ai_kb_fts(ai_kb_fts, rowid, heading, content) VALUES('delete', old.id, old.heading, old.content);
          INSERT INTO ai_kb_fts(rowid, heading, content) VALUES (new.id, new.heading, new.content);
        END;
      `;
      if (typeof this.db.exec === "function") await this.db.exec(kbFtsSql);
      else await this.db.prepare(kbFtsSql).run();
      this.hasKbFTS5 = true;
    } catch {
      this.hasKbFTS5 = false;
    }

    try {
      const tagFtsSql = `
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_tag_kb_fts USING fts5(heading, content, content='ai_tag_kb_chunks', content_rowid='id');
        CREATE TRIGGER IF NOT EXISTS ai_tag_kb_chunks_ai AFTER INSERT ON ai_tag_kb_chunks BEGIN
          INSERT INTO ai_tag_kb_fts(rowid, heading, content) VALUES (new.id, new.heading, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS ai_tag_kb_chunks_ad AFTER DELETE ON ai_tag_kb_chunks BEGIN
          INSERT INTO ai_tag_kb_fts(ai_tag_kb_fts, rowid, heading, content) VALUES('delete', old.id, old.heading, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS ai_tag_kb_chunks_au AFTER UPDATE ON ai_tag_kb_chunks BEGIN
          INSERT INTO ai_tag_kb_fts(ai_tag_kb_fts, rowid, heading, content) VALUES('delete', old.id, old.heading, old.content);
          INSERT INTO ai_tag_kb_fts(rowid, heading, content) VALUES (new.id, new.heading, new.content);
        END;
      `;
      if (typeof this.db.exec === "function") await this.db.exec(tagFtsSql);
      else await this.db.prepare(tagFtsSql).run();
      this.hasTagFTS5 = true;
    } catch {
      this.hasTagFTS5 = false;
    }

    this.initialized = true;
  }

  close(): void {
    // D1 lifecycle managed by Workers runtime
  }

  // =========================================================================
  // Application KB Pool (`kb`)
  // =========================================================================

  async upsertKbSource(input: KbSourceWriteInput): Promise<void> {
    await this.init();
    const now = input.updatedAt ?? Date.now();
    await this.db
      .prepare(
        `INSERT INTO ai_kb_sources (kb_id, title, description, mode, source_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(kb_id) DO UPDATE SET
           title = COALESCE(excluded.title, ai_kb_sources.title),
           description = COALESCE(excluded.description, ai_kb_sources.description),
           mode = excluded.mode,
           source_path = COALESCE(excluded.source_path, ai_kb_sources.source_path),
           updated_at = excluded.updated_at`
      )
      .bind(input.id, input.title ?? null, input.description ?? null, input.mode, input.sourcePath ?? null, now, now)
      .run();
  }

  async getKbSource(kbId: string): Promise<KbSourceInfo | null> {
    await this.init();
    const row = await this.db
      .prepare(
        `SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
                (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
                (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
         FROM ai_kb_sources s WHERE s.kb_id = ?`
      )
      .bind(kbId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      pool: "kb",
      id: String(row.kb_id),
      title: row.title ? String(row.title) : undefined,
      description: row.description ? String(row.description) : undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ? String(row.source_path) : undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  async listKbSources(kbIds?: string[]): Promise<KbSourceInfo[]> {
    await this.init();
    if (kbIds && kbIds.length === 0) return [];
    const where = kbIds ? `WHERE s.kb_id IN (${kbIds.map(() => "?").join(", ")})` : "";
    const stmt = this.db.prepare(
      `SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
              (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
              (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
       FROM ai_kb_sources s ${where} ORDER BY s.kb_id ASC`
    );
    const { results } = await (kbIds ? stmt.bind(...kbIds) : stmt).all<Record<string, unknown>>();
    return results.map((row) => ({
      pool: "kb",
      id: String(row.kb_id),
      title: row.title ? String(row.title) : undefined,
      description: row.description ? String(row.description) : undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ? String(row.source_path) : undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    }));
  }

  async deleteKb(kbId: string): Promise<boolean> {
    await this.init();
    const res = await this.db.prepare(`DELETE FROM ai_kb_sources WHERE kb_id = ?`).bind(kbId).run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  async upsertKbDocument(input: KbDocumentWriteInput): Promise<void> {
    await this.init();
    const now = input.updatedAt ?? Date.now();
    const stmts: D1LikePreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO ai_kb_sources (kb_id, mode, created_at, updated_at) VALUES (?, 'rag', ?, ?)
           ON CONFLICT(kb_id) DO NOTHING`
        )
        .bind(input.kbId, now, now),
      this.db
        .prepare(
          `INSERT INTO ai_kb_docs (kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(kb_id, doc_id) DO UPDATE SET
             title = excluded.title, content_hash = excluded.content_hash, mtime = excluded.mtime,
             size = excluded.size, tokens = excluded.tokens, metadata_json = excluded.metadata_json,
             updated_at = excluded.updated_at`
        )
        .bind(
          input.kbId,
          input.docId,
          input.title ?? null,
          input.contentHash,
          input.mtime ?? null,
          input.size ?? null,
          input.tokens,
          input.metadata ? JSON.stringify(input.metadata) : null,
          now
        ),
      this.db
        .prepare(`DELETE FROM ai_kb_chunks WHERE kb_id = ? AND doc_id = ?`)
        .bind(input.kbId, input.docId),
    ];
    for (const chunk of input.chunks) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO ai_kb_chunks (kb_id, doc_id, heading, content, tokens) VALUES (?, ?, ?, ?, ?)`
          )
          .bind(input.kbId, input.docId, chunk.heading, chunk.content, chunk.tokens)
      );
    }
    stmts.push(
      this.db.prepare(`UPDATE ai_kb_sources SET updated_at = ? WHERE kb_id = ?`).bind(now, input.kbId)
    );
    await this.runStatements(stmts);
  }

  async getKbDocument(kbId: string, docId: string): Promise<KnowledgeDocumentRecord | null> {
    await this.init();
    const row = await this.db
      .prepare(`SELECT * FROM ai_kb_docs WHERE kb_id = ? AND doc_id = ?`)
      .bind(kbId, docId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      pool: "kb",
      sourceId: String(row.kb_id),
      docId: String(row.doc_id),
      title: row.title ? String(row.title) : undefined,
      contentHash: String(row.content_hash),
      mtime: row.mtime != null ? Number(row.mtime) : undefined,
      size: row.size != null ? Number(row.size) : undefined,
      tokens: Number(row.tokens),
      metadata: parseMeta(row.metadata_json as string | null),
      updatedAt: Number(row.updated_at),
    };
  }

  async listKbDocuments(kbId: string): Promise<KnowledgeDocumentRecord[]> {
    await this.init();
    const { results } = await this.db
      .prepare(`SELECT * FROM ai_kb_docs WHERE kb_id = ? ORDER BY doc_id ASC`)
      .bind(kbId)
      .all<Record<string, unknown>>();
    return results.map((row) => ({
      pool: "kb",
      sourceId: String(row.kb_id),
      docId: String(row.doc_id),
      title: row.title ? String(row.title) : undefined,
      contentHash: String(row.content_hash),
      mtime: row.mtime != null ? Number(row.mtime) : undefined,
      size: row.size != null ? Number(row.size) : undefined,
      tokens: Number(row.tokens),
      metadata: parseMeta(row.metadata_json as string | null),
      updatedAt: Number(row.updated_at),
    }));
  }

  async deleteKbDocument(kbId: string, docId: string): Promise<boolean> {
    await this.init();
    const res = await this.db
      .prepare(`DELETE FROM ai_kb_docs WHERE kb_id = ? AND doc_id = ?`)
      .bind(kbId, docId)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  async searchKbChunks(options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): Promise<ScoredKnowledgeChunk[]> {
    await this.init();
    const { kbIds, query, limit, fallbackOnNoMatch } = options;
    if (kbIds.length === 0 || limit <= 0) return [];
    const trimmed = query.trim();
    if (!trimmed) return this.getKbChunks(kbIds, limit);

    const ph = kbIds.map(() => "?").join(", ");
    if (this.hasKbFTS5) {
      const ftsQ = buildFtsQuery(trimmed);
      if (ftsQ) {
        try {
          const { results } = await this.db
            .prepare(
              `SELECT c.id, c.kb_id, c.doc_id, c.heading, c.content, c.tokens, bm25(ai_kb_fts) AS rank
               FROM ai_kb_fts f JOIN ai_kb_chunks c ON c.id = f.rowid
               WHERE ai_kb_fts MATCH ? AND c.kb_id IN (${ph})
               ORDER BY rank ASC LIMIT ?`
            )
            .bind(ftsQ, ...kbIds, limit)
            .all<Record<string, unknown>>();
          if (results.length > 0) {
            return results.map((r) => ({
              id: Number(r.id),
              pool: "kb",
              sourceId: String(r.kb_id),
              docId: String(r.doc_id),
              heading: String(r.heading),
              content: String(r.content),
              tokens: Number(r.tokens),
              score: Math.abs(Number(r.rank ?? 0)) + 1,
              matchedBy: ["fts"],
            }));
          }
        } catch {
          // fallback below
        }
      }
    }

    const terms = extractKnowledgeQueryTerms(trimmed).slice(0, 12);
    if (terms.length > 0) {
      const conds = terms.map(() => "(c.heading LIKE ? ESCAPE '\\' OR c.content LIKE ? ESCAPE '\\')").join(" OR ");
      const likeParams = terms.flatMap((t) => [`%${escapeLike(t)}%`, `%${escapeLike(t)}%`]);
      const { results } = await this.db
        .prepare(`SELECT c.* FROM ai_kb_chunks c WHERE (${conds}) AND c.kb_id IN (${ph}) LIMIT ?`)
        .bind(...likeParams, ...kbIds, limit * 4)
        .all<Record<string, unknown>>();
      if (results.length > 0) {
        return scoreChunksLexically(
          results.map((r) => ({
            id: Number(r.id),
            pool: "kb" as const,
            sourceId: String(r.kb_id),
            docId: String(r.doc_id),
            heading: String(r.heading),
            content: String(r.content),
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

  async getKbChunks(kbIds: string[], limit: number): Promise<ScoredKnowledgeChunk[]> {
    await this.init();
    if (kbIds.length === 0 || limit <= 0) return [];
    const ph = kbIds.map(() => "?").join(", ");
    const { results } = await this.db
      .prepare(
        `SELECT id, kb_id, doc_id, heading, content, tokens FROM ai_kb_chunks
         WHERE kb_id IN (${ph}) ORDER BY kb_id ASC, doc_id ASC, id ASC LIMIT ?`
      )
      .bind(...kbIds, limit)
      .all<Record<string, unknown>>();
    return results.map((r) => ({
      id: Number(r.id),
      pool: "kb",
      sourceId: String(r.kb_id),
      docId: String(r.doc_id),
      heading: String(r.heading),
      content: String(r.content),
      tokens: Number(r.tokens),
      score: 1,
      matchedBy: ["direct"],
    }));
  }

  async getKbOutline(
    kbIds: string[],
    limit: number = 100
  ): Promise<Array<{ sourceId: string; docId: string; heading: string }>> {
    await this.init();
    if (kbIds.length === 0 || limit <= 0) return [];
    const ph = kbIds.map(() => "?").join(", ");
    const { results } = await this.db
      .prepare(
        `SELECT kb_id, doc_id, heading FROM ai_kb_chunks
         WHERE kb_id IN (${ph}) ORDER BY kb_id ASC, doc_id ASC, id ASC LIMIT ?`
      )
      .bind(...kbIds, limit)
      .all<{ kb_id: string; doc_id: string; heading: string }>();
    return results.map((r) => ({ sourceId: r.kb_id, docId: r.doc_id, heading: r.heading }));
  }

  // =========================================================================
  // Multi-Tenant Scoped Tag Pool (`tag`)
  // =========================================================================

  async upsertTagSource(input: TagSourceWriteInput): Promise<void> {
    await this.init();
    const now = input.updatedAt ?? Date.now();
    await this.db
      .prepare(
        `INSERT INTO ai_tag_kb_sources (scope, tag, title, description, mode, source_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, tag) DO UPDATE SET
           title = COALESCE(excluded.title, ai_tag_kb_sources.title),
           description = COALESCE(excluded.description, ai_tag_kb_sources.description),
           mode = excluded.mode,
           source_path = COALESCE(excluded.source_path, ai_tag_kb_sources.source_path),
           updated_at = excluded.updated_at`
      )
      .bind(input.scope, input.tag, input.title ?? null, input.description ?? null, input.mode, input.sourcePath ?? null, now, now)
      .run();
  }

  async getTagSource(scope: string, tag: string): Promise<TagSourceInfo | null> {
    await this.init();
    const row = await this.db
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
                (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
         FROM ai_tag_kb_sources s WHERE s.scope = ? AND s.tag = ?`
      )
      .bind(scope, tag)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      pool: "tag",
      scope: String(row.scope),
      tag: String(row.tag),
      canonicalTag: `${row.scope}:${row.tag}`,
      title: row.title ? String(row.title) : undefined,
      description: row.description ? String(row.description) : undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ? String(row.source_path) : undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  async listTagSources(tags: ScopedTagRef[]): Promise<TagSourceInfo[]> {
    await this.init();
    if (tags.length === 0) return [];
    const { sql, params } = buildTagPred(tags, "s");
    const { results } = await this.db
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
                (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
         FROM ai_tag_kb_sources s WHERE ${sql} ORDER BY s.scope ASC, s.tag ASC`
      )
      .bind(...params)
      .all<Record<string, unknown>>();
    return results.map((row) => ({
      pool: "tag",
      scope: String(row.scope),
      tag: String(row.tag),
      canonicalTag: `${row.scope}:${row.tag}`,
      title: row.title ? String(row.title) : undefined,
      description: row.description ? String(row.description) : undefined,
      mode: row.mode as KnowledgeMode,
      sourcePath: row.source_path ? String(row.source_path) : undefined,
      docCount: Number(row.doc_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      updatedAt: Number(row.updated_at),
    }));
  }

  async deleteTagSource(scope: string, tag: string): Promise<boolean> {
    await this.init();
    const { results: affected } = await this.db
      .prepare(`SELECT doc_id FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ?`)
      .bind(scope, tag)
      .all<{ doc_id: string }>();
    await this.db.prepare(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ?`).bind(scope, tag).run();
    for (const { doc_id } of affected) {
      const rem = await this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`)
        .bind(scope, doc_id)
        .first<{ cnt: number }>();
      if (Number(rem?.cnt ?? 0) === 0) {
        await this.db.prepare(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`).bind(scope, doc_id).run();
      }
    }
    const res = await this.db.prepare(`DELETE FROM ai_tag_kb_sources WHERE scope = ? AND tag = ?`).bind(scope, tag).run();
    return Number(res.meta?.changes ?? 0) > 0 || affected.length > 0;
  }

  async upsertTagDocument(input: TagDocumentWriteInput): Promise<void> {
    await this.init();
    const uniqueTags = Array.from(new Set(input.tags));
    if (uniqueTags.length === 0) return;

    const { results: existingTags } = await this.db
      .prepare(`SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`)
      .bind(input.scope, input.docId)
      .all<{ tag: string }>();
    const nextSet = new Set(uniqueTags);
    if (existingTags.some((r) => !nextSet.has(r.tag))) {
      throw new InvalidRequestError(
        `Document "${input.docId}" in scope "${input.scope}" is already associated with other tags; refusing cross-tag overwrite.`
      );
    }

    const now = input.updatedAt ?? Date.now();
    const pre: D1LikePreparedStatement[] = [];
    for (const tag of uniqueTags) {
      pre.push(
        this.db
          .prepare(
            `INSERT INTO ai_tag_kb_sources (scope, tag, mode, created_at, updated_at) VALUES (?, ?, 'rag', ?, ?)
             ON CONFLICT(scope, tag) DO UPDATE SET updated_at = excluded.updated_at`
          )
          .bind(input.scope, tag, now, now)
      );
    }
    pre.push(
      this.db
        .prepare(
          `INSERT INTO ai_tag_kb_docs (scope, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope, doc_id) DO UPDATE SET
             title = excluded.title, content_hash = excluded.content_hash, mtime = excluded.mtime,
             size = excluded.size, tokens = excluded.tokens, metadata_json = excluded.metadata_json,
             updated_at = excluded.updated_at`
        )
        .bind(
          input.scope,
          input.docId,
          input.title ?? null,
          input.contentHash,
          input.mtime ?? null,
          input.size ?? null,
          input.tokens,
          input.metadata ? JSON.stringify(input.metadata) : null,
          now
        ),
      this.db.prepare(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`).bind(input.scope, input.docId),
      this.db.prepare(`DELETE FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?`).bind(input.scope, input.docId)
    );
    for (const tag of uniqueTags) {
      pre.push(
        this.db
          .prepare(`INSERT INTO ai_tag_kb_doc_tags (scope, tag, doc_id) VALUES (?, ?, ?)`)
          .bind(input.scope, tag, input.docId)
      );
    }
    await this.runStatements(pre);

    for (const chunk of input.chunks) {
      await this.db
        .prepare(`INSERT INTO ai_tag_kb_chunks (scope, doc_id, heading, content, tokens) VALUES (?, ?, ?, ?, ?)`)
        .bind(input.scope, input.docId, chunk.heading, chunk.content, chunk.tokens)
        .run();
      const inserted = await this.db
        .prepare(`SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ? ORDER BY id DESC LIMIT 1`)
        .bind(input.scope, input.docId)
        .first<{ id: number }>();
      if (inserted) {
        const tagStmts = uniqueTags.map((tag) =>
          this.db
            .prepare(`INSERT INTO ai_tag_kb_chunk_tags (scope, tag, chunk_id) VALUES (?, ?, ?)`)
            .bind(input.scope, tag, inserted.id)
        );
        await this.runStatements(tagStmts);
      }
    }
  }

  async getTagDocument(scope: string, docId: string): Promise<KnowledgeDocumentRecord | null> {
    await this.init();
    const row = await this.db
      .prepare(`SELECT * FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`)
      .bind(scope, docId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    const { results: tagRows } = await this.db
      .prepare(`SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ? ORDER BY tag ASC`)
      .bind(scope, docId)
      .all<{ tag: string }>();
    const canonicalTags = tagRows.map((t) => `${scope}:${t.tag}`);
    return {
      pool: "tag",
      sourceId: canonicalTags[0] ?? scope,
      scope,
      tags: canonicalTags,
      docId: String(row.doc_id),
      title: row.title ? String(row.title) : undefined,
      contentHash: String(row.content_hash),
      mtime: row.mtime != null ? Number(row.mtime) : undefined,
      size: row.size != null ? Number(row.size) : undefined,
      tokens: Number(row.tokens),
      metadata: parseMeta(row.metadata_json as string | null),
      updatedAt: Number(row.updated_at),
    };
  }

  async listTagDocuments(tags: ScopedTagRef[]): Promise<KnowledgeDocumentRecord[]> {
    await this.init();
    if (tags.length === 0) return [];
    const allowedMap = new Map<string, Set<string>>();
    for (const ref of tags) {
      const set = allowedMap.get(ref.scope) ?? new Set<string>();
      set.add(ref.tag);
      allowedMap.set(ref.scope, set);
    }
    const { sql, params } = buildTagPred(tags, "dt");
    const { results } = await this.db
      .prepare(
        `SELECT DISTINCT d.* FROM ai_tag_kb_docs d
         JOIN ai_tag_kb_doc_tags dt ON dt.scope = d.scope AND dt.doc_id = d.doc_id
         WHERE ${sql} ORDER BY d.scope ASC, d.doc_id ASC`
      )
      .bind(...params)
      .all<Record<string, unknown>>();

    const out: KnowledgeDocumentRecord[] = [];
    for (const row of results) {
      const scope = String(row.scope);
      const docId = String(row.doc_id);
      const allowed = allowedMap.get(scope);
      const { results: tagRows } = await this.db
        .prepare(`SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ? ORDER BY tag ASC`)
        .bind(scope, docId)
        .all<{ tag: string }>();
      const canonicalTags = tagRows
        .filter((t) => allowed?.has(t.tag))
        .map((t) => `${scope}:${t.tag}`);
      out.push({
        pool: "tag",
        sourceId: canonicalTags[0] ?? scope,
        scope,
        tags: canonicalTags,
        docId,
        title: row.title ? String(row.title) : undefined,
        contentHash: String(row.content_hash),
        mtime: row.mtime != null ? Number(row.mtime) : undefined,
        size: row.size != null ? Number(row.size) : undefined,
        tokens: Number(row.tokens),
        metadata: parseMeta(row.metadata_json as string | null),
        updatedAt: Number(row.updated_at),
      });
    }
    return out;
  }

  async deleteTagDocument(scope: string, docId: string, tags?: string[]): Promise<boolean> {
    await this.init();
    if (tags !== undefined && tags.length === 0) return false;
    if (tags === undefined) {
      const res = await this.db
        .prepare(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`)
        .bind(scope, docId)
        .run();
      return Number(res.meta?.changes ?? 0) > 0;
    }
    let removed = 0;
    for (const tag of tags) {
      const res = await this.db
        .prepare(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ? AND doc_id = ?`)
        .bind(scope, tag, docId)
        .run();
      removed += Number(res.meta?.changes ?? 0);
      await this.db
        .prepare(
          `DELETE FROM ai_tag_kb_chunk_tags WHERE scope = ? AND tag = ? AND chunk_id IN (
             SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?
           )`
        )
        .bind(scope, tag, scope, docId)
        .run();
    }
    const rem = await this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`)
      .bind(scope, docId)
      .first<{ cnt: number }>();
    if (Number(rem?.cnt ?? 0) === 0 && removed > 0) {
      await this.db.prepare(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`).bind(scope, docId).run();
    }
    return removed > 0;
  }

  async searchTagChunks(options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): Promise<ScoredKnowledgeChunk[]> {
    await this.init();
    const { tags, query, limit, fallbackOnNoMatch } = options;
    if (tags.length === 0 || limit <= 0) return [];
    const trimmed = query.trim();
    if (!trimmed) return this.getTagChunks(tags, limit);

    const { sql: tagPred, params: tagParams } = buildTagPred(tags, "ct");
    if (this.hasTagFTS5) {
      const ftsQ = buildFtsQuery(trimmed);
      if (ftsQ) {
        try {
          const { results } = await this.db
            .prepare(
              `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                      (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred}) AS matched_tag,
                      bm25(ai_tag_kb_fts) AS rank
               FROM ai_tag_kb_fts f JOIN ai_tag_kb_chunks c ON c.id = f.rowid
               WHERE ai_tag_kb_fts MATCH ?
                 AND EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred})
               ORDER BY rank ASC LIMIT ?`
            )
            .bind(...tagParams, ftsQ, ...tagParams, limit)
            .all<Record<string, unknown>>();
          if (results.length > 0) {
            return results.map((r) => {
              const canonical = `${r.scope}:${r.matched_tag}`;
              return {
                id: Number(r.id),
                pool: "tag",
                sourceId: canonical,
                scope: String(r.scope),
                tags: [canonical],
                docId: String(r.doc_id),
                heading: String(r.heading),
                content: String(r.content),
                tokens: Number(r.tokens),
                score: Math.abs(Number(r.rank ?? 0)) + 1,
                matchedBy: ["fts"],
              };
            });
          }
        } catch {
          // fallback below
        }
      }
    }

    const terms = extractKnowledgeQueryTerms(trimmed).slice(0, 12);
    if (terms.length > 0) {
      const conds = terms.map(() => "(c.heading LIKE ? ESCAPE '\\' OR c.content LIKE ? ESCAPE '\\')").join(" OR ");
      const likeParams = terms.flatMap((t) => [`%${escapeLike(t)}%`, `%${escapeLike(t)}%`]);
      const { results } = await this.db
        .prepare(
          `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                  (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred}) AS matched_tag
           FROM ai_tag_kb_chunks c
           WHERE (${conds})
             AND EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred})
           LIMIT ?`
        )
        .bind(...tagParams, ...likeParams, ...tagParams, limit * 4)
        .all<Record<string, unknown>>();
      if (results.length > 0) {
        return scoreChunksLexically(
          results.map((r) => {
            const canonical = `${r.scope}:${r.matched_tag}`;
            return {
              id: Number(r.id),
              pool: "tag" as const,
              sourceId: canonical,
              scope: String(r.scope),
              tags: [canonical],
              docId: String(r.doc_id),
              heading: String(r.heading),
              content: String(r.content),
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

  async getTagChunks(tags: ScopedTagRef[], limit: number): Promise<ScoredKnowledgeChunk[]> {
    await this.init();
    if (tags.length === 0 || limit <= 0) return [];
    const { sql: tagPred, params: tagParams } = buildTagPred(tags, "ct");
    const { results } = await this.db
      .prepare(
        `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred}) AS matched_tag
         FROM ai_tag_kb_chunks c
         WHERE EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred})
         ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC LIMIT ?`
      )
      .bind(...tagParams, ...tagParams, limit)
      .all<Record<string, unknown>>();
    return results.map((r) => {
      const canonical = `${r.scope}:${r.matched_tag}`;
      return {
        id: Number(r.id),
        pool: "tag",
        sourceId: canonical,
        scope: String(r.scope),
        tags: [canonical],
        docId: String(r.doc_id),
        heading: String(r.heading),
        content: String(r.content),
        tokens: Number(r.tokens),
        score: 1,
        matchedBy: ["direct"],
      };
    });
  }

  async getTagOutline(
    tags: ScopedTagRef[],
    limit: number = 100
  ): Promise<Array<{ sourceId: string; docId: string; heading: string }>> {
    await this.init();
    if (tags.length === 0 || limit <= 0) return [];
    const { sql: tagPred, params: tagParams } = buildTagPred(tags, "ct");
    const { results } = await this.db
      .prepare(
        `SELECT c.scope, c.doc_id, c.heading,
                (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred}) AS matched_tag
         FROM ai_tag_kb_chunks c
         WHERE EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${tagPred})
         ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC LIMIT ?`
      )
      .bind(...tagParams, ...tagParams, limit)
      .all<{ scope: string; doc_id: string; heading: string; matched_tag: string }>();
    return results.map((r) => ({
      sourceId: `${r.scope}:${r.matched_tag}`,
      docId: r.doc_id,
      heading: r.heading,
    }));
  }

  async getStats(): Promise<KnowledgeStats> {
    await this.init();
    const count = async (table: string) =>
      Number((await this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).first<{ cnt: number }>())?.cnt ?? 0);
    const tagSources = await count("ai_tag_kb_sources");
    return {
      kb: {
        sources: await count("ai_kb_sources"),
        docs: await count("ai_kb_docs"),
        chunks: await count("ai_kb_chunks"),
        hasFTS5: this.hasKbFTS5,
      },
      tag: {
        sources: tagSources,
        docs: await count("ai_tag_kb_docs"),
        chunks: await count("ai_tag_kb_chunks"),
        tags: tagSources,
        hasFTS5: this.hasTagFTS5,
      },
    };
  }
}
