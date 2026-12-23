import { InvalidRequestError } from "../types/errors.js";
import type {
  KnowledgeDocumentRecord,
  KnowledgeMode,
  ScopedTagRef,
  ScoredKnowledgeChunk,
  TagDocumentWriteInput,
  TagSourceInfo,
  TagSourceWriteInput,
} from "../types/knowledge.js";
import { extractKnowledgeQueryTerms, scoreChunksLexically } from "../knowledge/query-utils.js";
import {
  buildFtsMatchQuery,
  buildTagPredicate,
  escapeLikePattern,
  safeParseJsonObject,
  type KnowledgeStoreContext,
  type TagChunkRow,
  type TagDocumentRow,
  type TagOutlineRow,
  type TagSourceRow,
} from "./sqlite-knowledge-schema.js";

function mapTagSourceRow(row: TagSourceRow): TagSourceInfo {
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

function hydrateTagChunks(
  rows: TagChunkRow[],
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

function deleteTagChunksInternal(ctx: KnowledgeStoreContext, scope: string, docId: string): void {
  ctx.getStatement(`
    DELETE FROM ai_tag_kb_chunk_tags
    WHERE chunk_id IN (SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?)
  `).run(scope, docId);
  if (ctx.hasTagFTS5) {
    ctx.getStatement(`
      DELETE FROM ai_tag_kb_fts
      WHERE rowid IN (SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?)
    `).run(scope, docId);
  }
  ctx.getStatement(`DELETE FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?`).run(scope, docId);
}

export function upsertTagSource(ctx: KnowledgeStoreContext, input: TagSourceWriteInput): void {
  const now = input.updatedAt ?? Date.now();
  ctx.getStatement(`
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

export function getTagSource(
  ctx: KnowledgeStoreContext,
  scope: string,
  tag: string
): TagSourceInfo | null {
  const row = ctx.getStatement(`
    SELECT s.scope, s.tag, s.title, s.description, s.mode, s.source_path, s.updated_at,
           (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
           (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
    FROM ai_tag_kb_sources s
    WHERE s.scope = ? AND s.tag = ?
  `).get(scope, tag) as TagSourceRow | undefined;

  return row ? mapTagSourceRow(row) : null;
}

export function listTagSources(
  ctx: KnowledgeStoreContext,
  tags: ScopedTagRef[]
): TagSourceInfo[] {
  if (tags.length === 0) return [];
  const { sql, params } = buildTagPredicate(tags, "s");
  const rows = ctx.db
    .prepare(
      `SELECT s.scope, s.tag, s.title, s.description, s.mode, s.source_path, s.updated_at,
              (SELECT COUNT(*) FROM ai_tag_kb_doc_tags dt WHERE dt.scope = s.scope AND dt.tag = s.tag) AS doc_count,
              (SELECT COUNT(*) FROM ai_tag_kb_chunk_tags ct WHERE ct.scope = s.scope AND ct.tag = s.tag) AS chunk_count
       FROM ai_tag_kb_sources s
       WHERE ${sql}
       ORDER BY s.scope ASC, s.tag ASC`
    )
    .all(...params) as TagSourceRow[];

  return rows.map(mapTagSourceRow);
}

export function deleteTagSource(
  ctx: KnowledgeStoreContext,
  scope: string,
  tag: string
): boolean {
  return ctx.runInTransaction(() => {
    const affectedDocs = ctx.getStatement(
      `SELECT doc_id FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ?`
    ).all(scope, tag) as Array<{ doc_id: string }>;

    ctx.getStatement(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ?`).run(scope, tag);
    ctx.getStatement(`DELETE FROM ai_tag_kb_chunk_tags WHERE scope = ? AND tag = ?`).run(
      scope,
      tag
    );

    if (affectedDocs.length > 0) {
      const docIds = affectedDocs.map((d) => d.doc_id);
      const BATCH = 400;
      for (let i = 0; i < docIds.length; i += BATCH) {
        const slice = docIds.slice(i, i + BATCH);
        const placeholders = slice.map(() => "?").join(", ");
        const stillTagged = new Set(
          (
            ctx.db
              .prepare(
                `SELECT DISTINCT doc_id FROM ai_tag_kb_doc_tags
                 WHERE scope = ? AND doc_id IN (${placeholders})`
              )
              .all(scope, ...slice) as Array<{ doc_id: string }>
          ).map((r) => r.doc_id)
        );
        const orphanIds = slice.filter((id) => !stillTagged.has(id));
        if (orphanIds.length > 0) {
          const orphanPh = orphanIds.map(() => "?").join(", ");
          ctx.db
            .prepare(
              `DELETE FROM ai_tag_kb_chunk_tags
               WHERE chunk_id IN (
                 SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id IN (${orphanPh})
               )`
            )
            .run(scope, ...orphanIds);
          if (ctx.hasTagFTS5) {
            ctx.db
              .prepare(
                `DELETE FROM ai_tag_kb_fts
                 WHERE rowid IN (
                   SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id IN (${orphanPh})
                 )`
              )
              .run(scope, ...orphanIds);
          }
          ctx.db
            .prepare(`DELETE FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id IN (${orphanPh})`)
            .run(scope, ...orphanIds);
          ctx.db
            .prepare(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id IN (${orphanPh})`)
            .run(scope, ...orphanIds);
        }
      }
    }

    const res = ctx.getStatement(
      `DELETE FROM ai_tag_kb_sources WHERE scope = ? AND tag = ?`
    ).run(scope, tag);
    return Number(res.changes ?? 0) > 0 || affectedDocs.length > 0;
  });
}

export function upsertTagDocument(ctx: KnowledgeStoreContext, input: TagDocumentWriteInput): void {
  const uniqueTags = Array.from(new Set(input.tags));
  if (uniqueTags.length === 0) return;

  const now = input.updatedAt ?? Date.now();
  ctx.runInTransaction(() => {
    // Prevent cross-tag hijacking/overwriting within the same scope when existing tags fall outside input.tags
    const existingTagRows = ctx.getStatement(
      `SELECT tag FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`
    ).all(input.scope, input.docId) as Array<{ tag: string }>;
    if (existingTagRows.length > 0) {
      const nextTagSet = new Set(uniqueTags);
      const hasUnauthorizedExistingTag = existingTagRows.some((r) => !nextTagSet.has(r.tag));
      if (hasUnauthorizedExistingTag) {
        throw new InvalidRequestError(
          `Document "${input.docId}" in scope "${input.scope}" is already associated with other tags; refusing cross-tag overwrite.`
        );
      }
    }

    for (const tag of uniqueTags) {
      ctx.getStatement(`
        INSERT INTO ai_tag_kb_sources (scope, tag, mode, created_at, updated_at)
        VALUES (?, ?, 'rag', ?, ?)
        ON CONFLICT(scope, tag) DO UPDATE SET updated_at = excluded.updated_at
      `).run(input.scope, tag, now, now);
    }

    ctx.getStatement(`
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

    ctx.getStatement(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`).run(
      input.scope,
      input.docId
    );
    const insertDocTag = ctx.getStatement(`
      INSERT INTO ai_tag_kb_doc_tags (scope, tag, doc_id) VALUES (?, ?, ?)
    `);
    for (const tag of uniqueTags) {
      insertDocTag.run(input.scope, tag, input.docId);
    }

    deleteTagChunksInternal(ctx, input.scope, input.docId);

    const insertChunk = ctx.getStatement(`
      INSERT INTO ai_tag_kb_chunks (scope, doc_id, heading, content, tokens)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertChunkTag = ctx.getStatement(`
      INSERT INTO ai_tag_kb_chunk_tags (scope, tag, chunk_id) VALUES (?, ?, ?)
    `);
    const insertFts = ctx.hasTagFTS5
      ? ctx.getStatement(`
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

export function getTagDocument(
  ctx: KnowledgeStoreContext,
  scope: string,
  docId: string
): KnowledgeDocumentRecord | null {
  const row = ctx.getStatement(`
    SELECT scope, doc_id, title, content_hash, mtime, size, tokens, metadata_json, updated_at
    FROM ai_tag_kb_docs
    WHERE scope = ? AND doc_id = ?
  `).get(scope, docId) as TagDocumentRow | undefined;

  if (!row) return null;
  const tagRows = ctx.getStatement(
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

export function listTagDocuments(
  ctx: KnowledgeStoreContext,
  tags: ScopedTagRef[]
): KnowledgeDocumentRecord[] {
  if (tags.length === 0) return [];
  const allowedMap = new Map<string, Set<string>>();
  for (const ref of tags) {
    let set = allowedMap.get(ref.scope);
    if (!set) {
      set = new Set();
      allowedMap.set(ref.scope, set);
    }
    set.add(ref.tag);
  }

  const { sql, params } = buildTagPredicate(tags, "dt");
  const rows = ctx.db
    .prepare(
      `SELECT DISTINCT d.scope, d.doc_id, d.title, d.content_hash, d.mtime, d.size, d.tokens, d.metadata_json, d.updated_at
       FROM ai_tag_kb_docs d
       JOIN ai_tag_kb_doc_tags dt ON dt.scope = d.scope AND dt.doc_id = d.doc_id
       WHERE ${sql}
       ORDER BY d.scope ASC, d.doc_id ASC`
    )
    .all(...params) as TagDocumentRow[];

  if (rows.length === 0) return [];

  // Batch-load tags per scope to eliminate N+1 queries and strictly filter by authorized whitelist
  const docIdsByScope = new Map<string, string[]>();
  for (const r of rows) {
    let list = docIdsByScope.get(r.scope);
    if (!list) {
      list = [];
      docIdsByScope.set(r.scope, list);
    }
    list.push(r.doc_id);
  }

  const docTagsMap = new Map<string, string[]>();
  const BATCH = 400;
  for (const [scope, docIds] of docIdsByScope.entries()) {
    const allowedTags = allowedMap.get(scope);
    if (!allowedTags) continue;
    for (let i = 0; i < docIds.length; i += BATCH) {
      const slice = docIds.slice(i, i + BATCH);
      const placeholders = slice.map(() => "?").join(", ");
      const tagRows = ctx.db
        .prepare(
          `SELECT doc_id, tag FROM ai_tag_kb_doc_tags
           WHERE scope = ? AND doc_id IN (${placeholders})
           ORDER BY tag ASC`
        )
        .all(scope, ...slice) as Array<{ doc_id: string; tag: string }>;
      for (const tr of tagRows) {
        // Never leak unauthorized tag names belonging to the same document
        if (!allowedTags.has(tr.tag)) continue;
        const mapKey = `${scope}\0${tr.doc_id}`;
        let arr = docTagsMap.get(mapKey);
        if (!arr) {
          arr = [];
          docTagsMap.set(mapKey, arr);
        }
        arr.push(`${scope}:${tr.tag}`);
      }
    }
  }

  return rows.map((row) => {
    const authorizedTags = docTagsMap.get(`${row.scope}\0${row.doc_id}`) ?? [];
    return {
      pool: "tag",
      sourceId: authorizedTags[0] ?? row.scope,
      scope: row.scope,
      tags: authorizedTags,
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

export function deleteTagDocument(
  ctx: KnowledgeStoreContext,
  scope: string,
  docId: string,
  tags?: string[]
): boolean {
  if (tags !== undefined && tags.length === 0) {
    return false;
  }
  return ctx.runInTransaction(() => {
    if (tags === undefined) {
      deleteTagChunksInternal(ctx, scope, docId);
      ctx.getStatement(`DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`).run(
        scope,
        docId
      );
      const res = ctx.getStatement(
        `DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`
      ).run(scope, docId);
      return Number(res.changes ?? 0) > 0;
    }

    let removed = 0;
    for (const tag of tags) {
      const res = ctx.getStatement(
        `DELETE FROM ai_tag_kb_doc_tags WHERE scope = ? AND tag = ? AND doc_id = ?`
      ).run(scope, tag, docId);
      removed += Number(res.changes ?? 0);
      ctx.getStatement(`
        DELETE FROM ai_tag_kb_chunk_tags
        WHERE scope = ? AND tag = ? AND chunk_id IN (
          SELECT id FROM ai_tag_kb_chunks WHERE scope = ? AND doc_id = ?
        )
      `).run(scope, tag, scope, docId);
    }

    const remaining = ctx.getStatement(
      `SELECT COUNT(*) AS cnt FROM ai_tag_kb_doc_tags WHERE scope = ? AND doc_id = ?`
    ).get(scope, docId) as { cnt: number };

    if (Number(remaining?.cnt ?? 0) === 0 && removed > 0) {
      deleteTagChunksInternal(ctx, scope, docId);
      ctx.getStatement(`DELETE FROM ai_tag_kb_docs WHERE scope = ? AND doc_id = ?`).run(
        scope,
        docId
      );
    }

    return removed > 0;
  });
}

export function searchTagChunks(
  ctx: KnowledgeStoreContext,
  options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }
): ScoredKnowledgeChunk[] {
  const { tags, query, limit, fallbackOnNoMatch } = options;
  if (tags.length === 0 || limit <= 0) return [];

  const trimmed = query.trim();
  if (!trimmed) {
    return getTagChunks(ctx, tags, limit);
  }

  const { sql: tagPred, params: tagParams } = buildTagPredicate(tags, "ct");

  // 1. FTS5 BM25 ranked search strictly scoped to authorized (scope, tag) pairs
  if (ctx.hasTagFTS5) {
    const ftsQuery = buildFtsMatchQuery(trimmed);
    if (ftsQuery) {
      try {
        const rows = ctx.db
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
          .all(ftsQuery, ...tagParams, limit) as TagChunkRow[];

        if (rows.length > 0) {
          return hydrateTagChunks(rows, ["fts"]);
        }
      } catch {
        // Fall through to lexical fallback
      }
    }
  }

  // 2. Lexical LIKE / CJK n-gram fallback strictly scoped to authorized (scope, tag) pairs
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
        `SELECT c.id, c.scope, c.doc_id, c.heading, c.content, c.tokens,
                MIN(ct.tag) AS matched_tag
         FROM ai_tag_kb_chunks c
         JOIN ai_tag_kb_chunk_tags ct ON ct.chunk_id = c.id
         WHERE (${likeConds}) AND ${tagPred}
         GROUP BY c.id
         LIMIT ?`
      )
      .all(...likeParams, ...tagParams, limit * 4) as TagChunkRow[];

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

  return fallbackOnNoMatch ? getTagChunks(ctx, tags, limit) : [];
}

export function getTagChunks(
  ctx: KnowledgeStoreContext,
  tags: ScopedTagRef[],
  limit: number
): ScoredKnowledgeChunk[] {
  if (tags.length === 0 || limit <= 0) return [];
  const { sql: tagPred, params: tagParams } = buildTagPredicate(tags, "ct");
  const rows = ctx.db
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
    .all(...tagParams, limit) as TagChunkRow[];

  return hydrateTagChunks(rows, ["direct"]);
}

export function getTagOutline(
  ctx: KnowledgeStoreContext,
  tags: ScopedTagRef[],
  limit: number = 100
): Array<{ sourceId: string; docId: string; heading: string }> {
  if (tags.length === 0 || limit <= 0) return [];
  const { sql: tagPred, params: tagParams } = buildTagPredicate(tags, "ct");
  const rows = ctx.db
    .prepare(
      `SELECT c.scope, c.doc_id, c.heading, MIN(ct.tag) AS matched_tag
       FROM ai_tag_kb_chunks c
       JOIN ai_tag_kb_chunk_tags ct ON ct.chunk_id = c.id
       WHERE ${tagPred}
       GROUP BY c.id
       ORDER BY c.scope ASC, c.doc_id ASC, c.id ASC
       LIMIT ?`
    )
    .all(...tagParams, limit) as TagOutlineRow[];

  return rows.map((r) => ({
    sourceId: `${r.scope}:${r.matched_tag}`,
    docId: r.doc_id,
    heading: r.heading,
  }));
}
