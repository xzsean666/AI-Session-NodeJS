import type {
  KeywordDocFrequencyResult,
  MemoryListFilter,
  MemoryRecord,
  MemoryStats,
  MemoryTagSummary,
} from "../types/memory.js";
import type {
  MemoryFTSQueryHit,
  MemoryFTSQueryOptions,
  MemoryKeywordQueryHit,
  MemoryKeywordQueryOptions,
} from "./memory-storage-interface.js";
import {
  hydrateMemoryRow,
  sanitizeFtsQueryTokens,
  type MemoryStoreContext,
  type RawMemoryRow,
} from "./sqlite-memory-schema.js";

const FTS_MAX_SCANNED_ROWS = 2500;

export function batchLoadTags(
  getStatement: (sql: string) => any,
  ids: string[]
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  const BATCH = 400;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    const placeholders = slice.map(() => "?").join(", ");
    const sql = `SELECT memory_id, tag FROM ai_memory_tags WHERE memory_id IN (${placeholders}) ORDER BY tag ASC`;
    const rows = getStatement(sql).all(...slice) as Array<{ memory_id: string; tag: string }>;
    for (const r of rows) {
      let arr = map.get(r.memory_id);
      if (!arr) {
        arr = [];
        map.set(r.memory_id, arr);
      }
      arr.push(r.tag);
    }
  }
  return map;
}

export function queryByKeywords(
  ctx: MemoryStoreContext,
  options: MemoryKeywordQueryOptions
): MemoryKeywordQueryHit[] {
  const { scope, tags, keywords } = options;
  if (!tags.length || !keywords.length) return [];

  const uniqueKeywords = Array.from(
    new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))
  );
  if (uniqueKeywords.length === 0) return [];

  const limit = options.limit ?? 80;
  const matchMode = options.matchMode ?? "any";
  const now = options.now ?? Date.now();
  const cutoff =
    options.lookbackDays !== undefined ? now - options.lookbackDays * 86400_000 : undefined;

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
  const prefixStmt = ctx.getStatement(singleKwSql);
  const exactStmt = ctx.getStatement(exactKwSql);

  for (const kw of uniqueKeywords) {
    const kwRows = (
      kw.length >= 2
        ? prefixStmt.all(scope, kw, `${kw}\u{10ffff}`, ...tags)
        : exactStmt.all(scope, kw, ...tags)
    ) as Array<{ memory_id: string; keyword: string }>;

    for (let i = 0; i < kwRows.length; i++) {
      const r = kwRows[i];
      const arr = hitMap.get(r.memory_id);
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
  const candidateMeta = new Map<
    string,
    { matchedQueryTerms: string[]; exactMatches: number; prefixMatches: number }
  >();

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
    const rowSql =
      cutoff !== undefined
        ? `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND created_at >= ? ORDER BY created_at DESC LIMIT ?`
        : `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?`;
    const rowParams: unknown[] = [...candidateIds, now];
    if (cutoff !== undefined) rowParams.push(cutoff);
    rowParams.push(limit);
    loadedRows.push(...(ctx.db.prepare(rowSql).all(...rowParams) as RawMemoryRow[]));
  } else {
    const MAX_BIND = 400;
    for (let i = 0; i < candidateIds.length; i += MAX_BIND) {
      const slice = candidateIds.slice(i, i + MAX_BIND);
      const idPlaceholders = slice.map(() => "?").join(", ");
      const rowSql =
        cutoff !== undefined
          ? `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND created_at >= ?`
          : `SELECT * FROM ai_memories WHERE id IN (${idPlaceholders}) AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)`;
      const rowParams: unknown[] = [...slice, now];
      if (cutoff !== undefined) rowParams.push(cutoff);
      loadedRows.push(...(ctx.db.prepare(rowSql).all(...rowParams) as RawMemoryRow[]));
    }
    loadedRows.sort((a, b) => b.created_at - a.created_at);
    loadedRows.length = Math.min(loadedRows.length, limit);
  }

  if (loadedRows.length === 0) return [];
  const tagMap = batchLoadTags(
    ctx.getStatement,
    loadedRows.map((r) => r.id)
  );

  return loadedRows.map((row) => {
    const meta = candidateMeta.get(row.id)!;
    return {
      memory: hydrateMemoryRow(ctx.getStatement, row, tagMap.get(row.id) ?? []),
      matchedKeywords: meta.matchedQueryTerms,
      exactMatches: meta.exactMatches,
      prefixMatches: meta.prefixMatches,
    };
  });
}

export function queryByFTS(
  ctx: MemoryStoreContext,
  options: MemoryFTSQueryOptions
): MemoryFTSQueryHit[] {
  if (!ctx.hasFTS5) return [];
  const { scope, tags, query } = options;
  if (!tags.length || !query.trim()) return [];

  const words =
    ctx.ftsTokenizer === "trigram"
      ? sanitizeFtsQueryTokens(query).filter((w) => w.length >= 3)
      : sanitizeFtsQueryTokens(query);
  if (words.length === 0) return [];

  const ftsMatch =
    ctx.ftsTokenizer === "trigram"
      ? words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" OR ")
      : words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" OR ");
  const limit = options.limit ?? 80;
  const now = options.now ?? Date.now();
  const cutoff =
    options.lookbackDays !== undefined ? now - options.lookbackDays * 86400_000 : undefined;

  const tagPlaceholders = tags.map(() => "?").join(", ");
  const timeClause = cutoff !== undefined ? "AND m.created_at >= ?" : "";

  try {
    // First pass uses a single CROSS JOIN query (fast path matching original latency).
    // Only widen to FTS_MAX_SCANNED_ROWS when another scope saturates the initial BM25 window,
    // preventing cross-tenant recall starvation while bounding total work to FTS_MAX_SCANNED_ROWS.
    const batchSize = Math.min(Math.max(limit * 2, 120), 250);
    const firstPassSql = `
      SELECT m.*, f.rank_score
      FROM (
        SELECT rowid AS rid, bm25(ai_memories_fts) AS rank_score
        FROM ai_memories_fts
        WHERE ai_memories_fts MATCH ?
        ORDER BY rank_score ASC
        LIMIT ?
      ) f
      CROSS JOIN ai_memories m ON m.rowid = f.rid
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
    const firstParams: unknown[] = [ftsMatch, batchSize, scope, now, ...tags];
    if (cutoff !== undefined) firstParams.push(cutoff);
    firstParams.push(limit);

    let collected = ctx.getStatement(firstPassSql).all(...firstParams) as Array<
      RawMemoryRow & { rank_score: number }
    >;

    // Only widen to FTS_MAX_SCANNED_ROWS when the initial BM25 window yields too few
    // in-scope matches (e.g. cross-tenant saturation starving this tenant's recall).
    const starvationThreshold = Math.min(limit, 8);
    if (collected.length < starvationThreshold && FTS_MAX_SCANNED_ROWS > batchSize) {
      const widenedParams: unknown[] = [ftsMatch, FTS_MAX_SCANNED_ROWS, scope, now, ...tags];
      if (cutoff !== undefined) widenedParams.push(cutoff);
      widenedParams.push(limit);

      collected = ctx.getStatement(firstPassSql).all(...widenedParams) as Array<
        RawMemoryRow & { rank_score: number }
      >;
    }

    if (collected.length === 0) return [];
    collected.sort((a, b) => {
      if (a.rank_score !== b.rank_score) return a.rank_score - b.rank_score;
      return b.created_at - a.created_at;
    });
    const finalRows = collected.slice(0, limit);
    const tagMap = batchLoadTags(
      ctx.getStatement,
      finalRows.map((r) => r.id)
    );
    return finalRows.map((row) => ({
      memory: hydrateMemoryRow(ctx.getStatement, row, tagMap.get(row.id) ?? []),
      // SQLite bm25() returns negative scores where lower = better match; invert for intuitive positive scores.
      bm25Score: Number.isFinite(row.rank_score) ? -row.rank_score : 0,
    }));
  } catch {
    return [];
  }
}

export function getKeywordDocumentFrequencies(
  ctx: MemoryStoreContext,
  scope: string,
  tags: string[],
  keywords: string[]
): KeywordDocFrequencyResult {
  const frequencies = new Map<string, number>();
  if (!tags.length) {
    return { totalActiveMemories: 0, frequencies };
  }

  const now = Date.now();
  const sortedTags = [...tags].sort();
  const totalCacheKey = `${scope}\0${sortedTags.join("\x01")}`;
  let cacheEntry = ctx.idfCache.get(totalCacheKey);

  if (!cacheEntry) {
    const tagPlaceholders = sortedTags.map(() => "?").join(", ");
    const totalRow = ctx.getStatement(`
        SELECT COUNT(DISTINCT t.memory_id) AS cnt
        FROM ai_memory_tags t
        JOIN ai_memories m ON m.id = t.memory_id
        WHERE t.scope = ? AND t.tag IN (${tagPlaceholders})
          AND m.status = 'active'
          AND (m.expires_at IS NULL OR m.expires_at > ?)
      `).get(scope, ...sortedTags, now) as { cnt?: number } | undefined;
    cacheEntry = { totalActiveMemories: Number(totalRow?.cnt ?? 0), frequencies: new Map() };
    ctx.idfCache.set(totalCacheKey, cacheEntry);
  }

  const totalActiveMemories = cacheEntry.totalActiveMemories;
  if (totalActiveMemories === 0 || keywords.length === 0) {
    return { totalActiveMemories, frequencies };
  }

  const uniqueKeywords = Array.from(
    new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))
  );
  if (uniqueKeywords.length === 0) {
    return { totalActiveMemories, frequencies };
  }

  const kwCacheMap = cacheEntry.frequencies;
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
    const rows = ctx.getStatement(`
        SELECT k.keyword, COUNT(DISTINCT k.memory_id) AS doc_count
        FROM ai_memory_keywords k
        INDEXED BY idx_memory_keywords_lookup
        JOIN ai_memory_tags t ON t.memory_id = k.memory_id AND t.scope = k.scope
        JOIN ai_memories m ON m.id = k.memory_id
        WHERE k.scope = ?
          AND k.keyword IN (${kwPlaceholders})
          AND t.scope = ?
          AND t.tag IN (${tagPlaceholders})
          AND m.status = 'active'
          AND (m.expires_at IS NULL OR m.expires_at > ?)
        GROUP BY k.keyword
      `).all(scope, ...missingKeywords, scope, ...sortedTags, now) as Array<{
      keyword: string;
      doc_count: number;
    }>;

    const found = new Set<string>();
    for (const r of rows) {
      const cnt = Number(r.doc_count ?? 0);
      frequencies.set(r.keyword, cnt);
      ctx.idfCache.setKeywordFrequency(cacheEntry, r.keyword, cnt);
      found.add(r.keyword);
    }
    for (const kw of missingKeywords) {
      if (!found.has(kw)) {
        ctx.idfCache.setKeywordFrequency(cacheEntry, kw, 0);
        frequencies.set(kw, 0);
      }
    }
  }

  return { totalActiveMemories, frequencies };
}

export function listMemories(
  ctx: Pick<MemoryStoreContext, "db" | "getStatement">,
  filter: MemoryListFilter = {}
): MemoryRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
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

  const rows = ctx.db.prepare(sql).all(...params) as RawMemoryRow[];
  if (rows.length === 0) return [];
  const tagMap = batchLoadTags(
    ctx.getStatement,
    rows.map((r) => r.id)
  );
  return rows.map((r) => hydrateMemoryRow(ctx.getStatement, r, tagMap.get(r.id) ?? []));
}

export function listMemoryTags(
  ctx: Pick<MemoryStoreContext, "db">,
  scope?: string
): MemoryTagSummary[] {
  const whereClause = scope
    ? "WHERE t.scope = ? AND m.status != 'deleted'"
    : "WHERE m.status != 'deleted'";
  const sql = `
    SELECT
      t.scope,
      t.tag,
      COUNT(DISTINCT m.id) AS count,
      SUM(CASE WHEN m.status = 'active' THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN m.status = 'active' AND m.pinned = 1 THEN 1 ELSE 0 END) AS pinned_count,
      MAX(m.updated_at) AS last_updated_at
    FROM ai_memory_tags t
    JOIN ai_memories m ON m.id = t.memory_id
    ${whereClause}
    GROUP BY t.scope, t.tag
    ORDER BY t.scope ASC, t.tag ASC
  `;

  const rows = (scope ? ctx.db.prepare(sql).all(scope) : ctx.db.prepare(sql).all()) as Array<{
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

export function getMemoryStats(
  ctx: Pick<MemoryStoreContext, "db">,
  scope?: string,
  tag?: string
): MemoryStats {
  const clauses: string[] = [];
  const params: unknown[] = [];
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

  const row = ctx.db
    .prepare(`
      SELECT
        COUNT(DISTINCT m.id) AS total,
        COUNT(DISTINCT CASE WHEN m.status = 'active' THEN m.id END) AS active,
        COUNT(DISTINCT CASE WHEN m.status = 'superseded' THEN m.id END) AS superseded,
        COUNT(DISTINCT CASE WHEN m.status = 'archived' THEN m.id END) AS archived,
        COUNT(DISTINCT CASE WHEN m.status = 'deleted' THEN m.id END) AS deleted,
        COUNT(DISTINCT CASE WHEN m.status = 'active' AND m.pinned = 1 THEN m.id END) AS pinned
      FROM ${fromSql}
      ${whereSql}
    `)
    .get(...params) as Record<string, number> | undefined;

  // Accurate token sum avoiding DISTINCT collapse when two memories share same token count
  const tokRow = ctx.db
    .prepare(`
      SELECT COALESCE(SUM(tokens), 0) AS total_tokens
      FROM (
        SELECT DISTINCT m.id, m.tokens
        FROM ${fromSql}
        ${whereSql ? `${whereSql} AND m.status = 'active'` : "WHERE m.status = 'active'"}
      )
    `)
    .get(...params) as { total_tokens?: number } | undefined;

  const tagsCount = tag ? (Number(row?.total ?? 0) > 0 ? 1 : 0) : listMemoryTags(ctx, scope).length;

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
