import type {
  KbDocumentWriteInput,
  KbSourceInfo,
  KbSourceWriteInput,
  KnowledgeDocumentRecord,
  KnowledgeMode,
  ScoredKnowledgeChunk,
} from "../types/knowledge.js";
import { extractKnowledgeQueryTerms, scoreChunksLexically } from "../knowledge/query-utils.js";
import {
  buildFtsMatchQuery,
  escapeLikePattern,
  safeParseJsonObject,
  type KbChunkRow,
  type KbDocumentRow,
  type KbFtsChunkRow,
  type KbOutlineRow,
  type KbSourceRow,
  type KnowledgeStoreContext,
} from "./sqlite-knowledge-schema.js";

function mapKbSourceRow(row: KbSourceRow): KbSourceInfo {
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

function mapKbDocumentRow(row: KbDocumentRow): KnowledgeDocumentRecord {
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

function deleteKbChunksInternal(ctx: KnowledgeStoreContext, kbId: string, docId: string): void {
  if (ctx.hasKbFTS5) {
    ctx.getStatement(`
      DELETE FROM ai_kb_fts
      WHERE rowid IN (SELECT id FROM ai_kb_chunks WHERE kb_id = ? AND doc_id = ?)
    `).run(kbId, docId);
  }
  ctx.getStatement(`DELETE FROM ai_kb_chunks WHERE kb_id = ? AND doc_id = ?`).run(kbId, docId);
}

export function upsertKbSource(ctx: KnowledgeStoreContext, input: KbSourceWriteInput): void {
  const now = input.updatedAt ?? Date.now();
  ctx.getStatement(`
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

export function getKbSource(ctx: KnowledgeStoreContext, kbId: string): KbSourceInfo | null {
  const row = ctx.getStatement(`
    SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
           (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
           (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
    FROM ai_kb_sources s
    WHERE s.kb_id = ?
  `).get(kbId) as KbSourceRow | undefined;

  return row ? mapKbSourceRow(row) : null;
}

export function listKbSources(ctx: KnowledgeStoreContext, kbIds?: string[]): KbSourceInfo[] {
  if (kbIds && kbIds.length === 0) return [];
  let rows: KbSourceRow[];

  if (kbIds && kbIds.length > 0) {
    const placeholders = kbIds.map(() => "?").join(", ");
    rows = ctx.db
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
    rows = ctx.getStatement(`
      SELECT s.kb_id, s.title, s.description, s.mode, s.source_path, s.updated_at,
             (SELECT COUNT(*) FROM ai_kb_docs d WHERE d.kb_id = s.kb_id) AS doc_count,
             (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.kb_id = s.kb_id) AS chunk_count
      FROM ai_kb_sources s
      ORDER BY s.kb_id ASC
    `).all();
  }

  return rows.map(mapKbSourceRow);
}

export function deleteKb(ctx: KnowledgeStoreContext, kbId: string): boolean {
  return ctx.runInTransaction(() => {
    if (ctx.hasKbFTS5) {
      ctx.getStatement(`DELETE FROM ai_kb_fts WHERE kb_id = ?`).run(kbId);
    }
    ctx.getStatement(`DELETE FROM ai_kb_chunks WHERE kb_id = ?`).run(kbId);
    ctx.getStatement(`DELETE FROM ai_kb_docs WHERE kb_id = ?`).run(kbId);
    const res = ctx.getStatement(`DELETE FROM ai_kb_sources WHERE kb_id = ?`).run(kbId);
    return Number(res.changes ?? 0) > 0;
  });
}

export function upsertKbDocument(ctx: KnowledgeStoreContext, input: KbDocumentWriteInput): void {
  const now = input.updatedAt ?? Date.now();
  ctx.runInTransaction(() => {
    ctx.getStatement(`
      INSERT INTO ai_kb_sources (kb_id, mode, created_at, updated_at)
      VALUES (?, 'rag', ?, ?)
      ON CONFLICT(kb_id) DO NOTHING
    `).run(input.kbId, now, now);

    ctx.getStatement(`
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

    deleteKbChunksInternal(ctx, input.kbId, input.docId);

    const insertChunk = ctx.getStatement(`
      INSERT INTO ai_kb_chunks (kb_id, doc_id, heading, content, tokens)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertFts = ctx.hasKbFTS5
      ? ctx.getStatement(`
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

    ctx.getStatement(`UPDATE ai_kb_sources SET updated_at = ? WHERE kb_id = ?`).run(
      now,
      input.kbId
    );
  });
}

export function getKbDocument(
  ctx: KnowledgeStoreContext,
  kbId: string,
  docId: string
): KnowledgeDocumentRecord | null {
  const row = ctx.getStatement(`
    SELECT kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at
    FROM ai_kb_docs
    WHERE kb_id = ? AND doc_id = ?
  `).get(kbId, docId) as KbDocumentRow | undefined;

  return row ? mapKbDocumentRow(row) : null;
}

export function listKbDocuments(
  ctx: KnowledgeStoreContext,
  kbId: string
): KnowledgeDocumentRecord[] {
  const rows = ctx.getStatement(`
    SELECT kb_id, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at
    FROM ai_kb_docs
    WHERE kb_id = ?
    ORDER BY doc_id ASC
  `).all(kbId) as KbDocumentRow[];

  return rows.map(mapKbDocumentRow);
}

export function deleteKbDocument(
  ctx: KnowledgeStoreContext,
  kbId: string,
  docId: string
): boolean {
  return ctx.runInTransaction(() => {
    deleteKbChunksInternal(ctx, kbId, docId);
    const res = ctx.getStatement(`DELETE FROM ai_kb_docs WHERE kb_id = ? AND doc_id = ?`).run(
      kbId,
      docId
    );
    return Number(res.changes ?? 0) > 0;
  });
}

export function searchKbChunks(
  ctx: KnowledgeStoreContext,
  options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }
): ScoredKnowledgeChunk[] {
  const { kbIds, query, limit, fallbackOnNoMatch } = options;
  if (kbIds.length === 0 || limit <= 0) return [];

  const trimmed = query.trim();
  if (!trimmed) {
    return getKbChunks(ctx, kbIds, limit);
  }

  const placeholders = kbIds.map(() => "?").join(", ");

  // 1. FTS5 BM25 ranked search (strictly scoped by kb_id IN (...))
  if (ctx.hasKbFTS5) {
    const ftsQuery = buildFtsMatchQuery(trimmed);
    if (ftsQuery) {
      try {
        const rows = ctx.db
          .prepare(
            `SELECT c.id, c.kb_id, c.doc_id, c.heading, c.content, c.tokens, bm25(ai_kb_fts) AS rank
             FROM ai_kb_fts f
             JOIN ai_kb_chunks c ON c.id = f.rowid
             WHERE ai_kb_fts MATCH ? AND c.kb_id IN (${placeholders})
             ORDER BY rank ASC
             LIMIT ?`
          )
          .all(ftsQuery, ...kbIds, limit) as KbFtsChunkRow[];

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
    const likeConds = terms
      .map(() => "(c.heading LIKE ? ESCAPE '\\' OR c.content LIKE ? ESCAPE '\\')")
      .join(" OR ");
    const likeParams: string[] = [];
    for (const term of terms) {
      const pat = `%${escapeLikePattern(term)}%`;
      likeParams.push(pat, pat);
    }

    const rows = ctx.db
      .prepare(
        `SELECT c.id, c.kb_id, c.doc_id, c.heading, c.content, c.tokens
         FROM ai_kb_chunks c
         WHERE (${likeConds}) AND c.kb_id IN (${placeholders})
         LIMIT ?`
      )
      .all(...likeParams, ...kbIds, limit * 4) as KbChunkRow[];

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

  return fallbackOnNoMatch ? getKbChunks(ctx, kbIds, limit) : [];
}

export function getKbChunks(
  ctx: KnowledgeStoreContext,
  kbIds: string[],
  limit: number
): ScoredKnowledgeChunk[] {
  if (kbIds.length === 0 || limit <= 0) return [];
  const placeholders = kbIds.map(() => "?").join(", ");
  const rows = ctx.db
    .prepare(
      `SELECT id, kb_id, doc_id, heading, content, tokens
       FROM ai_kb_chunks
       WHERE kb_id IN (${placeholders})
       ORDER BY kb_id ASC, doc_id ASC, id ASC
       LIMIT ?`
    )
    .all(...kbIds, limit) as KbChunkRow[];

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

export function getKbOutline(
  ctx: KnowledgeStoreContext,
  kbIds: string[],
  limit: number = 100
): Array<{ sourceId: string; docId: string; heading: string }> {
  if (kbIds.length === 0 || limit <= 0) return [];
  const placeholders = kbIds.map(() => "?").join(", ");
  const rows = ctx.db
    .prepare(
      `SELECT kb_id, doc_id, heading
       FROM ai_kb_chunks
       WHERE kb_id IN (${placeholders})
       ORDER BY kb_id ASC, doc_id ASC, id ASC
       LIMIT ?`
    )
    .all(...kbIds, limit) as KbOutlineRow[];

  return rows.map((r) => ({ sourceId: r.kb_id, docId: r.doc_id, heading: r.heading }));
}
