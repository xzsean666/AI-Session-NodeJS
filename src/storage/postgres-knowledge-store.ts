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
import type { PgLikeClient, PgLikePool } from "./postgres-storage.js";
import type { IAsyncKnowledgeStore } from "./knowledge-store-interface.js";

function parseMeta(raw: unknown): Record<string, unknown> | undefined {
  const obj =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return undefined;
          }
        })()
      : raw;
  return obj && typeof obj === "object" && !Array.isArray(obj)
    ? (obj as Record<string, unknown>)
    : undefined;
}

function buildTagPred(
  tags: ScopedTagRef[],
  alias: string,
  params: unknown[]
): string {
  const clauses = tags.map(
    (ref) => `(${alias}.scope = $${params.push(ref.scope)} AND ${alias}.tag = $${params.push(ref.tag)})`
  );
  return `(${clauses.join(" OR ")})`;
}

/**
 * Zero-dependency, runtime-agnostic PostgreSQL dual-pool knowledge store (`IAsyncKnowledgeStore`).
 * Physically isolates `ai_kb_*` and `ai_tag_kb_*` with cascading FKs, `JSONB` metadata,
 * and generated `tsvector` + `GIN` full-text search (`ts_rank_cd` with `ILIKE` fallback).
 */
export class PostgresKnowledgeStore implements IAsyncKnowledgeStore {
  private readonly pool: PgLikePool;
  private initialized = false;

  constructor(pool: PgLikePool) {
    this.pool = pool;
  }

  private async withTransaction<T>(fn: (client: PgLikeClient) => Promise<T>): Promise<T> {
    if (typeof this.pool.connect !== "function") return fn(this.pool);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release?.();
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ai_kb_sources (
        kb_id TEXT PRIMARY KEY,
        title TEXT,
        description TEXT,
        mode TEXT NOT NULL DEFAULT 'rag',
        source_path TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_kb_docs (
        kb_id TEXT NOT NULL REFERENCES ai_kb_sources(kb_id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL,
        title TEXT,
        content_hash TEXT NOT NULL,
        mtime BIGINT,
        size BIGINT,
        tokens INTEGER NOT NULL DEFAULT 0,
        metadata JSONB,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (kb_id, doc_id)
      );
      CREATE TABLE IF NOT EXISTS ai_kb_chunks (
        id BIGSERIAL PRIMARY KEY,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        heading TEXT NOT NULL,
        content TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        search_tsv tsvector GENERATED ALWAYS AS (
          to_tsvector('simple', coalesce(heading, '') || ' ' || coalesce(content, ''))
        ) STORED,
        FOREIGN KEY (kb_id, doc_id) REFERENCES ai_kb_docs(kb_id, doc_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pg_kb_chunks_kb_doc ON ai_kb_chunks(kb_id, doc_id);
      CREATE INDEX IF NOT EXISTS idx_pg_kb_chunks_tsv ON ai_kb_chunks USING GIN (search_tsv);

      CREATE TABLE IF NOT EXISTS ai_tag_kb_sources (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        title TEXT,
        description TEXT,
        mode TEXT NOT NULL DEFAULT 'rag',
        source_path TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (scope, tag)
      );
      CREATE TABLE IF NOT EXISTS ai_tag_kb_docs (
        scope TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT,
        content_hash TEXT NOT NULL,
        mtime BIGINT,
        size BIGINT,
        tokens INTEGER NOT NULL DEFAULT 0,
        metadata JSONB,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (scope, doc_id)
      );
      CREATE TABLE IF NOT EXISTS ai_tag_kb_doc_tags (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        PRIMARY KEY (scope, tag, doc_id),
        FOREIGN KEY (scope, tag) REFERENCES ai_tag_kb_sources(scope, tag) ON DELETE CASCADE,
        FOREIGN KEY (scope, doc_id) REFERENCES ai_tag_kb_docs(scope, doc_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS ai_tag_kb_chunks (
        id BIGSERIAL PRIMARY KEY,
        scope TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        heading TEXT NOT NULL,
        content TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        search_tsv tsvector GENERATED ALWAYS AS (
          to_tsvector('simple', coalesce(heading, '') || ' ' || coalesce(content, ''))
        ) STORED,
        FOREIGN KEY (scope, doc_id) REFERENCES ai_tag_kb_docs(scope, doc_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pg_tag_kb_chunks_tsv ON ai_tag_kb_chunks USING GIN (search_tsv);
      CREATE TABLE IF NOT EXISTS ai_tag_kb_chunk_tags (
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        chunk_id BIGINT NOT NULL REFERENCES ai_tag_kb_chunks(id) ON DELETE CASCADE,
        PRIMARY KEY (scope, tag, chunk_id),
        FOREIGN KEY (scope, tag) REFERENCES ai_tag_kb_sources(scope, tag) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pg_tag_kb_chunk_tags_chunk ON ai_tag_kb_chunk_tags(chunk_id);
    `);
    this.initialized = true;
  }

  close(): void {
    // Pool lifecycle managed by caller
  }

  // Application KB Pool (`kb`)
  async upsertKbSource(input: KbSourceWriteInput): Promise<void> {
    await this.init();
    const now = input.updatedAt ?? Date.now();
    await this.pool.query(
      `INSERT INTO ai_kb_sources (kb_id, title, description, mode, source_path, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (kb_id) DO UPDATE SET
         title = COALESCE(EXCLUDED.title, ai_kb_sources.title),
         description = COALESCE(EXCLUDED.description, ai_kb_sources.description),
         mode = EXCLUDED.mode,
         source_path = COALESCE(EXCLUDED.source_path, ai_kb_sources.source_path),
         updated_at = EXCLUDED.updated_at`,
      [input.id, input.title ?? null, input.description ?? null, input.mode, input.sourcePath ?? null, now, now]
    );
  }

  async getKbSource(kbId: string): Promise<KbSourceInfo | null> {
    await this.init();
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT s.*,
              (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
              (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
       FROM ai_kb_sources s WHERE s.kb_id = $1`,
      [kbId]
    );
    const row = res.rows[0];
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
    const res = kbIds
      ? await this.pool.query<Record<string, unknown>>(
          `SELECT s.*,
                  (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
                  (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
           FROM ai_kb_sources s WHERE s.kb_id = ANY($1::text[]) ORDER BY s.kb_id ASC`,
          [kbIds]
        )
      : await this.pool.query<Record<string, unknown>>(
          `SELECT s.*,
                  (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
                  (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
           FROM ai_kb_sources s ORDER BY s.kb_id ASC`
        );
    return res.rows.map((row) => ({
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
    const res = await this.pool.query(`DELETE FROM ai_kb_sources WHERE kb_id = $1`, [kbId]);
    return (res.rowCount ?? 0) > 0;
  }

  async upsertKbDocument(input: KbDocumentWriteInput): Promise<void> {
    await this.init();
    const now = input.updatedAt ?? Date.now();
    await this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO ai_kb_sources (kb_id, mode, created_at, updated_at) VALUES ($1,'rag',$2,$3)
         ON CONFLICT (kb_id) DO NOTHING`,
        [input.kbId, now, now]
      );
      await client.query(
        `INSERT INTO ai_kb_docs (kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
         ON CONFLICT (kb_id, doc_id) DO UPDATE SET
           title = EXCLUDED.title, content_hash = EXCLUDED.content_hash, mtime = EXCLUDED.mtime,
           size = EXCLUDED.size, tokens = EXCLUDED.tokens, metadata = EXCLUDED.metadata, updated_at = EXCLUDED.updated_at`,
        [
          input.kbId,
          input.docId,
          input.title ?? null,
          input.contentHash,
          input.mtime ?? null,
          input.size ?? null,
          input.tokens,
          input.metadata ? JSON.stringify(input.metadata) : null,
          now,
        ]
      );
      await client.query(`DELETE FROM ai_kb_chunks WHERE kb_id = $1 AND doc_id = $2`, [
        input.kbId,
        input.docId,
      ]);
      for (const c of input.chunks) {
        await client.query(
          `INSERT INTO ai_kb_chunks (kb_id, doc_id, heading, content, tokens) VALUES ($1,$2,$3,$4,$5)`,
          [input.kbId, input.docId, c.heading, c.content, c.tokens]
        );
      }
      await client.query(`UPDATE ai_kb_sources SET updated_at = $1 WHERE kb_id = $2`, [
        now,
        input.kbId,
      ]);
    });
  }

  async getKbDocument(kbId: string, docId: string): Promise<KnowledgeDocumentRecord | null> {
    await this.init();
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM ai_kb_docs WHERE kb_id = $1 AND doc_id = $2`,
      [kbId, docId]
    );
    const row = res.rows[0];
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
      metadata: parseMeta(row.metadata),
      updatedAt: Number(row.updated_at),
    };
  }

  async listKbDocuments(kbId: string): Promise<KnowledgeDocumentRecord[]> {
    await this.init();
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM ai_kb_docs WHERE kb_id = $1 ORDER BY doc_id ASC`,
      [kbId]
    );
    return res.rows.map((row) => ({
      pool: "kb",
      sourceId: String(row.kb_id),
      docId: String(row.doc_id),
      title: row.title ? String(row.title) : undefined,
      contentHash: String(row.content_hash),
      mtime: row.mtime != null ? Number(row.mtime) : undefined,
      size: row.size != null ? Number(row.size) : undefined,
      tokens: Number(row.tokens),
      metadata: parseMeta(row.metadata),
      updatedAt: Number(row.updated_at),
    }));
  }

  async deleteKbDocument(kbId: string, docId: string): Promise<boolean> {
    await this.init();
    const res = await this.pool.query(`DELETE FROM ai_kb_docs WHERE kb_id = $1 AND doc_id = $2`, [
      kbId,
      docId,
    ]);
    return (res.rowCount ?? 0) > 0;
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

    const terms = extractKnowledgeQueryTerms(trimmed).slice(0, 12);
    if (terms.length > 0) {
      try {
        const res = await this.pool.query<Record<string, unknown>>(
          `SELECT id, kb_id, doc_id, heading, content, tokens,
                  ts_rank_cd(search_tsv, to_tsquery('simple', $1)) AS rank
           FROM ai_kb_chunks
           WHERE search_tsv @@ to_tsquery('simple', $1) AND kb_id = ANY($2::text[])
           ORDER BY rank DESC LIMIT $3`,
          [terms.join(" | "), kbIds, limit]
        );
        if (res.rows.length > 0) {
          return res.rows.map((r) => ({
            id: Number(r.id),
            pool: "kb",
            sourceId: String(r.kb_id),
            docId: String(r.doc_id),
            heading: String(r.heading),
            content: String(r.content),
            tokens: Number(r.tokens),
            score: Number(r.rank ?? 1),
            matchedBy: ["fts"],
          }));
        }
      } catch {
        // ILIKE fallback below
      }
      const params: unknown[] = [kbIds];
      const conds = terms
        .map((t) => {
          const p = params.push(`%${t.replace(/[%_\\]/g, "\\$&")}%`);
          return `(heading ILIKE $${p} ESCAPE '\\' OR content ILIKE $${p} ESCAPE '\\')`;
        })
        .join(" OR ");
      params.push(limit * 4);
      const res = await this.pool.query<Record<string, unknown>>(
        `SELECT id, kb_id, doc_id, heading, content, tokens FROM ai_kb_chunks
         WHERE kb_id = ANY($1::text[]) AND (${conds}) LIMIT $${params.length}`,
        params
      );
      if (res.rows.length > 0) {
        return scoreChunksLexically(
          res.rows.map((r) => ({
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
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, kb_id, doc_id, heading, content, tokens FROM ai_kb_chunks
       WHERE kb_id = ANY($1::text[]) ORDER BY kb_id ASC, doc_id ASC, id ASC LIMIT $2`,
      [kbIds, limit]
    );
    return res.rows.map((r) => ({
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
    const res = await this.pool.query<{ kb_id: string; doc_id: string; heading: string }>(
      `SELECT kb_id, doc_id, heading FROM ai_kb_chunks
       WHERE kb_id = ANY($1::text[]) ORDER BY kb_id ASC, doc_id ASC, id ASC LIMIT $2`,
      [kbIds, limit]
    );
    return res.rows.map((r) => ({ sourceId: r.kb_id, docId: r.doc_id, heading: r.heading }));
  }

  // Multi-Tenant Scoped Tag Pool (`tag`)
  async upsertTagSource(input: TagSourceWriteInput): Promise<void> {
    await this.init();
    const now = input.updatedAt ?? Date.now();
    await this.pool.query(
      `INSERT INTO ai_tag_kb_sources (scope, tag, title, description, mode, source_path, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (scope, tag) DO UPDATE SET
         title = COALESCE(EXCLUDED.title, ai_tag_kb_sources.title),
         description = COALESCE(EXCLUDED.description, ai_tag_kb_sources.description),
         mode = EXCLUDED.mode,
         source_path = COALESCE(EXCLUDED.source_path, ai_tag_kb_sources.source_path),
         updated_at = EXCLUDED.updated_at`,
      [input.scope, input.tag, input.title ?? null, input.description ?? null, input.mode, input.sourcePath ?? null, now, now]
    );
  }

  async getTagSource(scope: string, tag: string): Promise<TagSourceInfo | null> {
    await this.init();
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT s.*,
              (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
              (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
       FROM ai_tag_kb_sources s WHERE s.scope = $1 AND s.tag = $2`,
      [scope, tag]
    );
    const row = res.rows[0];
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
    const params: unknown[] = [];
    const pred = buildTagPred(tags, "s", params);
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT s.*,
              (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
              (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
       FROM ai_tag_kb_sources s WHERE ${pred} ORDER BY s.scope ASC, s.tag ASC`,
      params
    );
    return res.rows.map((row) => ({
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
    return this.withTransaction(async (client) => {
      const affected = await client.query<{ doc_id: string }>(
        `SELECT doc_id FROM ai_tag_kb_doc_tags WHERE scope = $1 AND tag = $2`,
        [scope, tag]
      );
      await client.query(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = $1 AND tag = $2`, [
        scope,
        tag,
      ]);
      for (const { doc_id } of affected.rows) {
        const rem = await client.query<{ cnt: number | string }>(
          `SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2`,
          [scope, doc_id]
        );
        if (Number(rem.rows[0]?.cnt ?? 0) === 0) {
          await client.query(`DELETE FROM ai_tag_kb_docs WHERE scope = $1 AND doc_id = $2`, [
            scope,
            doc_id,
          ]);
        }
      }
      const res = await client.query(`DELETE FROM ai_tag_kb_sources WHERE scope = $1 AND tag = $2`, [
        scope,
        tag,
      ]);
      return (res.rowCount ?? 0) > 0 || affected.rows.length > 0;
    });
  }

  async upsertTagDocument(input: TagDocumentWriteInput): Promise<void> {
    await this.init();
    const uniqueTags = Array.from(new Set(input.tags));
    if (uniqueTags.length === 0) return;
    const now = input.updatedAt ?? Date.now();
    await this.withTransaction(async (client) => {
      const existingTags = await client.query<{ tag: string }>(
        `SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2`,
        [input.scope, input.docId]
      );
      const nextSet = new Set(uniqueTags);
      if (existingTags.rows.some((r) => !nextSet.has(r.tag))) {
        throw new InvalidRequestError(
          `Document "${input.docId}" in scope "${input.scope}" is already associated with other tags; refusing cross-tag overwrite.`
        );
      }
      for (const tag of uniqueTags) {
        await client.query(
          `INSERT INTO ai_tag_kb_sources (scope, tag, mode, created_at, updated_at) VALUES ($1,$2,'rag',$3,$4)
           ON CONFLICT (scope, tag) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
          [input.scope, tag, now, now]
        );
      }
      await client.query(
        `INSERT INTO ai_tag_kb_docs (scope, doc_id, title, content_hash, mtime, size, tokens, metadata, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
         ON CONFLICT (scope, doc_id) DO UPDATE SET
           title = EXCLUDED.title, content_hash = EXCLUDED.content_hash, mtime = EXCLUDED.mtime,
           size = EXCLUDED.size, tokens = EXCLUDED.tokens, metadata = EXCLUDED.metadata, updated_at = EXCLUDED.updated_at`,
        [
          input.scope,
          input.docId,
          input.title ?? null,
          input.contentHash,
          input.mtime ?? null,
          input.size ?? null,
          input.tokens,
          input.metadata ? JSON.stringify(input.metadata) : null,
          now,
        ]
      );
      await client.query(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2`, [
        input.scope,
        input.docId,
      ]);
      await client.query(`DELETE FROM ai_tag_kb_chunks WHERE scope = $1 AND doc_id = $2`, [
        input.scope,
        input.docId,
      ]);
      for (const tag of uniqueTags) {
        await client.query(
          `INSERT INTO ai_tag_kb_doc_tags (scope, tag, doc_id) VALUES ($1,$2,$3)`,
          [input.scope, tag, input.docId]
        );
      }
      for (const c of input.chunks) {
        const res = await client.query<{ id: number | string }>(
          `INSERT INTO ai_tag_kb_chunks (scope, doc_id, heading, content, tokens)
           VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [input.scope, input.docId, c.heading, c.content, c.tokens]
        );
        const chunkId = res.rows[0]?.id;
        if (chunkId !== undefined) {
          for (const tag of uniqueTags) {
            await client.query(
              `INSERT INTO ai_tag_kb_chunk_tags (scope, tag, chunk_id) VALUES ($1,$2,$3)`,
              [input.scope, tag, chunkId]
            );
          }
        }
      }
    });
  }

  async getTagDocument(scope: string, docId: string): Promise<KnowledgeDocumentRecord | null> {
    await this.init();
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM ai_tag_kb_docs WHERE scope = $1 AND doc_id = $2`,
      [scope, docId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const tagRes = await this.pool.query<{ tag: string }>(
      `SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2 ORDER BY tag ASC`,
      [scope, docId]
    );
    const canonicalTags = tagRes.rows.map((t) => `${scope}:${t.tag}`);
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
      metadata: parseMeta(row.metadata),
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
    const params: unknown[] = [];
    const pred = buildTagPred(tags, "dt", params);
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT DISTINCT d.* FROM ai_tag_kb_docs d
       JOIN ai_tag_kb_doc_tags dt ON dt.scope = d.scope AND dt.doc_id = d.doc_id
       WHERE ${pred} ORDER BY d.scope ASC, d.doc_id ASC`,
      params
    );
    const out: KnowledgeDocumentRecord[] = [];
    for (const row of res.rows) {
      const scope = String(row.scope);
      const docId = String(row.doc_id);
      const allowed = allowedMap.get(scope);
      const tagRes = await this.pool.query<{ tag: string }>(
        `SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2 ORDER BY tag ASC`,
        [scope, docId]
      );
      const canonicalTags = tagRes.rows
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
        metadata: parseMeta(row.metadata),
        updatedAt: Number(row.updated_at),
      });
    }
    return out;
  }

  async deleteTagDocument(scope: string, docId: string, tags?: string[]): Promise<boolean> {
    await this.init();
    if (tags !== undefined && tags.length === 0) return false;
    return this.withTransaction(async (client) => {
      if (tags === undefined) {
        const res = await client.query(`DELETE FROM ai_tag_kb_docs WHERE scope = $1 AND doc_id = $2`, [
          scope,
          docId,
        ]);
        return (res.rowCount ?? 0) > 0;
      }
      const res = await client.query(
        `DELETE FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2 AND tag = ANY($3::text[])`,
        [scope, docId, tags]
      );
      const removed = Number(res.rowCount ?? 0);
      await client.query(
        `DELETE FROM ai_tag_kb_chunk_tags WHERE scope = $1 AND tag = ANY($2::text[])
         AND chunk_id IN (SELECT id FROM ai_tag_kb_chunks WHERE scope = $1 AND doc_id = $3)`,
        [scope, tags, docId]
      );
      const rem = await client.query<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = $1 AND doc_id = $2`,
        [scope, docId]
      );
      if (Number(rem.rows[0]?.cnt ?? 0) === 0 && removed > 0) {
        await client.query(`DELETE FROM ai_tag_kb_docs WHERE scope = $1 AND doc_id = $2`, [
          scope,
          docId,
        ]);
      }
      return removed > 0;
    });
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

    const terms = extractKnowledgeQueryTerms(trimmed).slice(0, 12);
    if (terms.length > 0) {
      try {
        const params: unknown[] = [terms.join(" | ")];
        const pred = buildTagPred(tags, "ct", params);
        params.push(limit);
        const res = await this.pool.query<Record<string, unknown>>(
          `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                  (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred}) AS matched_tag,
                  ts_rank_cd(c.search_tsv, to_tsquery('simple', $1)) AS rank
           FROM ai_tag_kb_chunks c
           WHERE c.search_tsv @@ to_tsquery('simple', $1)
             AND EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred})
           ORDER BY rank DESC LIMIT $${params.length}`,
          params
        );
        if (res.rows.length > 0) {
          return res.rows.map((r) => {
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
              score: Number(r.rank ?? 1),
              matchedBy: ["fts"],
            };
          });
        }
      } catch {
        // fallback below
      }
      const params: unknown[] = [];
      const pred = buildTagPred(tags, "ct", params);
      const conds = terms
        .map((t) => {
          const p = params.push(`%${t.replace(/[%_\\]/g, "\\$&")}%`);
          return `(c.heading ILIKE $${p} ESCAPE '\\' OR c.content ILIKE $${p} ESCAPE '\\')`;
        })
        .join(" OR ");
      params.push(limit * 4);
      const res = await this.pool.query<Record<string, unknown>>(
        `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred}) AS matched_tag
         FROM ai_tag_kb_chunks c
         WHERE (${conds}) AND EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred})
         LIMIT $${params.length}`,
        params
      );
      if (res.rows.length > 0) {
        return scoreChunksLexically(
          res.rows.map((r) => {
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
    const params: unknown[] = [];
    const pred = buildTagPred(tags, "ct", params);
    params.push(limit);
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
              (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred}) AS matched_tag
       FROM ai_tag_kb_chunks c
       WHERE EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred})
       ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC LIMIT $${params.length}`,
      params
    );
    return res.rows.map((r) => {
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
    const params: unknown[] = [];
    const pred = buildTagPred(tags, "ct", params);
    params.push(limit);
    const res = await this.pool.query<{ scope: string; doc_id: string; heading: string; matched_tag: string }>(
      `SELECT c.scope, c.doc_id, c.heading,
              (SELECT MIN(ct.tag) FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred}) AS matched_tag
       FROM ai_tag_kb_chunks c
       WHERE EXISTS (SELECT 1 FROM ai_tag_kb_chunk_tags ct WHERE ct.chunk_id = c.id AND ${pred})
       ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC LIMIT $${params.length}`,
      params
    );
    return res.rows.map((r) => ({
      sourceId: `${r.scope}:${r.matched_tag}`,
      docId: r.doc_id,
      heading: r.heading,
    }));
  }

  async getStats(): Promise<KnowledgeStats> {
    await this.init();
    const count = async (table: string) =>
      Number((await this.pool.query<{ cnt: number | string }>(`SELECT COUNT(*) AS cnt FROM ${table}`)).rows[0]?.cnt ?? 0);
    const tagSources = await count("ai_tag_kb_sources");
    return {
      kb: {
        sources: await count("ai_kb_sources"),
        docs: await count("ai_kb_docs"),
        chunks: await count("ai_kb_chunks"),
        hasFTS5: true,
      },
      tag: {
        sources: tagSources,
        docs: await count("ai_tag_kb_docs"),
        chunks: await count("ai_tag_kb_chunks"),
        tags: tagSources,
        hasFTS5: true,
      },
    };
  }
}
