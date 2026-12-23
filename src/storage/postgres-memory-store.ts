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
import type { PgLikeClient, PgLikePool } from "./postgres-storage.js";
import type {
  IMemoryStorage,
  MemoryFTSQueryHit,
  MemoryFTSQueryOptions,
  MemoryKeywordQueryHit,
  MemoryKeywordQueryOptions,
  MemoryPruneResult,
} from "./memory-storage-interface.js";

interface RawPgMemoryRow {
  id: string;
  scope: string;
  summary: string;
  kind: string;
  importance: number | string;
  pinned: boolean;
  status: string;
  supersedes_id: string | null;
  content_hash: string;
  tokens: number | string;
  source_user_id: string | null;
  source_session_id: string | null;
  source_msg_id: string | null;
  keywords: unknown;
  metadata: unknown;
  hit_count: number | string;
  last_accessed_at: number | string | null;
  expires_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

function generateId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (typeof g.crypto?.randomUUID === "function") {
    return `mem_${g.crypto.randomUUID()}`;
  }
  return `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function parseJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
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
  return obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length > 0
    ? (obj as Record<string, unknown>)
    : undefined;
}

function toRecord(row: RawPgMemoryRow, tags: string[]): MemoryRecord {
  return {
    id: row.id,
    scope: row.scope,
    tags,
    summary: row.summary,
    kind: row.kind as MemoryKind,
    importance: Number(row.importance),
    pinned: Boolean(row.pinned),
    status: row.status as MemoryStatus,
    supersedesId: row.supersedes_id ?? undefined,
    contentHash: row.content_hash,
    tokens: Number(row.tokens),
    sourceUserId: row.source_user_id ?? undefined,
    sourceSessionId: row.source_session_id ?? undefined,
    sourceMsgId: row.source_msg_id ?? undefined,
    keywords: parseJsonArray(row.keywords),
    metadata: parseJsonObject(row.metadata),
    hitCount: Number(row.hit_count),
    lastAccessedAt: row.last_accessed_at != null ? Number(row.last_accessed_at) : undefined,
    expiresAt: row.expires_at != null ? Number(row.expires_at) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Zero-dependency, runtime-agnostic PostgreSQL persistent memory store implementing `IMemoryStorage`.
 * Uses `JSONB`, cascading foreign keys, `GIN` keyword/tag indexes, and native PostgreSQL
 * `tsvector` full-text search (`websearch_to_tsquery` + `ts_rank_cd` with `ILIKE` fallback).
 */
export class PostgresMemoryStorage implements IMemoryStorage {
  private readonly pool: PgLikePool;
  private initialized = false;

  constructor(pool: PgLikePool) {
    this.pool = pool;
  }

  private async withTransaction<T>(fn: (client: PgLikeClient) => Promise<T>): Promise<T> {
    if (typeof this.pool.connect !== "function") {
      return fn(this.pool);
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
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
      CREATE TABLE IF NOT EXISTS ai_memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        summary TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact',
        importance REAL NOT NULL DEFAULT 0.5,
        pinned BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'active',
        supersedes_id TEXT,
        content_hash TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        source_user_id TEXT,
        source_session_id TEXT,
        source_msg_id TEXT,
        keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
        keywords_text TEXT NOT NULL DEFAULT '',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at BIGINT,
        expires_at BIGINT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        search_tsv tsvector GENERATED ALWAYS AS (
          to_tsvector('simple', coalesce(summary, '') || ' ' || coalesce(keywords_text, ''))
        ) STORED
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_memories_scope_status_time
        ON ai_memories(scope, status, created_at DESC);
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_memories_scope_hash
        ON ai_memories(scope, content_hash);
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_memories_tsv
        ON ai_memories USING GIN (search_tsv);
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ai_memory_tags (
        memory_id TEXT NOT NULL REFERENCES ai_memories(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (memory_id, scope, tag)
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_memory_tags_lookup
        ON ai_memory_tags(scope, tag, created_at DESC);
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ai_memory_keywords (
        memory_id TEXT NOT NULL REFERENCES ai_memories(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        keyword TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (memory_id, scope, keyword)
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_memory_keywords_lookup
        ON ai_memory_keywords(scope, keyword, memory_id);
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ai_memory_events (
        id BIGSERIAL PRIMARY KEY,
        memory_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT,
        created_at BIGINT NOT NULL
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_memory_events_mid
        ON ai_memory_events(memory_id, created_at DESC);
    `);

    this.initialized = true;
  }

  private async batchLoadTags(ids: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (ids.length === 0) return map;
    const res = await this.pool.query<{ memory_id: string; tag: string }>(
      `SELECT memory_id, tag FROM ai_memory_tags WHERE memory_id = ANY($1::text[]) ORDER BY tag ASC`,
      [ids]
    );
    for (const r of res.rows) {
      const arr = map.get(r.memory_id) ?? [];
      arr.push(r.tag);
      map.set(r.memory_id, arr);
    }
    return map;
  }

  private buildKeywordsText(summary: string, keywords: string[]): string {
    const extra = extractQueryKeywords(summary, { minLength: 2, maxLength: 32, maxCount: 40 });
    return Array.from(new Set([...keywords, ...extra])).join(" ");
  }

  async save(input: MemoryRecordInput): Promise<MemoryRecord> {
    await this.init();
    const now = Date.now();
    const id = input.id ?? generateId();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;
    const kind: MemoryKind = input.kind ?? "fact";
    const importance = Math.max(0, Math.min(1, input.importance ?? 0.5));
    const pinned = Boolean(input.pinned);
    const status: MemoryStatus = input.status ?? "active";
    const tags = Array.from(new Set(input.tags.filter(Boolean)));
    const keywords = normalizeKeywords(input.keywords, {
      minLength: 2,
      maxLength: 32,
      maxCount: 32,
    });
    const keywordsText = this.buildKeywordsText(input.summary, keywords);

    await this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO ai_memories (
          id, scope, summary, kind, importance, pinned, status, supersedes_id,
          content_hash, tokens, source_user_id, source_session_id, source_msg_id,
          keywords, keywords_text, metadata, hit_count, last_accessed_at, expires_at,
          created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,0,NULL,$17,$18,$19)`,
        [
          id,
          input.scope,
          input.summary,
          kind,
          importance,
          pinned,
          status,
          input.supersedesId ?? null,
          input.contentHash,
          input.tokens,
          input.sourceUserId ?? null,
          input.sourceSessionId ?? null,
          input.sourceMsgId ?? null,
          JSON.stringify(keywords),
          keywordsText,
          JSON.stringify(input.metadata ?? {}),
          input.expiresAt ?? null,
          createdAt,
          updatedAt,
        ]
      );
      for (const tag of tags) {
        await client.query(
          `INSERT INTO ai_memory_tags (memory_id, scope, tag, created_at)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [id, input.scope, tag, createdAt]
        );
      }
      for (const kw of keywords) {
        await client.query(
          `INSERT INTO ai_memory_keywords (memory_id, scope, keyword, weight)
           VALUES ($1,$2,$3,1.0) ON CONFLICT DO NOTHING`,
          [id, input.scope, kw]
        );
      }
    });

    return (await this.getById(id))!;
  }

  async getById(id: string): Promise<MemoryRecord | null> {
    await this.init();
    const res = await this.pool.query<RawPgMemoryRow>(`SELECT * FROM ai_memories WHERE id = $1`, [
      id,
    ]);
    const row = res.rows[0];
    if (!row) return null;
    const tagMap = await this.batchLoadTags([id]);
    return toRecord(row, tagMap.get(id) ?? []);
  }

  async update(id: string, patch: MemoryRecordPatch): Promise<MemoryRecord | null> {
    const existing = await this.getById(id);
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
    const keywordsText = this.buildKeywordsText(summary, keywords);

    await this.withTransaction(async (client) => {
      await client.query(
        `UPDATE ai_memories
         SET summary=$1, kind=$2, importance=$3, pinned=$4, status=$5,
             supersedes_id=$6, content_hash=$7, tokens=$8, keywords=$9::jsonb,
             keywords_text=$10, metadata=$11::jsonb, expires_at=$12, updated_at=$13
         WHERE id=$14`,
        [
          summary,
          kind,
          importance,
          pinned,
          status,
          supersedesId ?? null,
          contentHash,
          tokens,
          JSON.stringify(keywords),
          keywordsText,
          JSON.stringify(metadata ?? {}),
          expiresAt ?? null,
          updatedAt,
          id,
        ]
      );
      if (patch.tags !== undefined) {
        await client.query(`DELETE FROM ai_memory_tags WHERE memory_id = $1`, [id]);
        for (const tag of tags) {
          await client.query(
            `INSERT INTO ai_memory_tags (memory_id, scope, tag, created_at)
             VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
            [id, existing.scope, tag, existing.createdAt]
          );
        }
      }
      if (patch.keywords !== undefined) {
        await client.query(`DELETE FROM ai_memory_keywords WHERE memory_id = $1`, [id]);
        for (const kw of keywords) {
          await client.query(
            `INSERT INTO ai_memory_keywords (memory_id, scope, keyword, weight)
             VALUES ($1,$2,$3,1.0) ON CONFLICT DO NOTHING`,
            [id, existing.scope, kw]
          );
        }
      }
    });

    return this.getById(id);
  }

  async delete(id: string, hardDelete: boolean = false): Promise<boolean> {
    const existing = await this.getById(id);
    if (!existing) return false;
    if (hardDelete) {
      const res = await this.pool.query(`DELETE FROM ai_memories WHERE id = $1`, [id]);
      return (res.rowCount ?? 0) > 0;
    }
    return (await this.update(id, { status: "deleted" })) !== null;
  }

  async findByContentHash(scope: string, contentHash: string): Promise<MemoryRecord | null> {
    await this.init();
    const res = await this.pool.query<RawPgMemoryRow>(
      `SELECT * FROM ai_memories
       WHERE scope = $1 AND content_hash = $2 AND status = 'active'
         AND (expires_at IS NULL OR expires_at > $3)
       ORDER BY created_at DESC LIMIT 1`,
      [scope, contentHash, Date.now()]
    );
    const row = res.rows[0];
    if (!row) return null;
    const tagMap = await this.batchLoadTags([row.id]);
    return toRecord(row, tagMap.get(row.id) ?? []);
  }

  async findBySourceMessage(
    scope: string,
    sourceMsgId: string,
    contentHash?: string
  ): Promise<MemoryRecord | null> {
    await this.init();
    const res = contentHash
      ? await this.pool.query<RawPgMemoryRow>(
          `SELECT * FROM ai_memories WHERE scope = $1 AND source_msg_id = $2 AND content_hash = $3 LIMIT 1`,
          [scope, sourceMsgId, contentHash]
        )
      : await this.pool.query<RawPgMemoryRow>(
          `SELECT * FROM ai_memories WHERE scope = $1 AND source_msg_id = $2 ORDER BY created_at DESC LIMIT 1`,
          [scope, sourceMsgId]
        );
    const row = res.rows[0];
    if (!row) return null;
    const tagMap = await this.batchLoadTags([row.id]);
    return toRecord(row, tagMap.get(row.id) ?? []);
  }

  async queryByKeywords(options: MemoryKeywordQueryOptions): Promise<MemoryKeywordQueryHit[]> {
    await this.init();
    const { scope, tags, keywords } = options;
    if (!tags.length || !keywords.length) return [];

    const uniqueKeywords = Array.from(
      new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))
    );
    if (uniqueKeywords.length === 0) return [];

    const now = options.now ?? Date.now();
    const limit = options.limit ?? 80;
    const matchMode = options.matchMode ?? "any";
    const cutoff =
      options.lookbackDays !== undefined ? now - options.lookbackDays * 86400_000 : undefined;

    const hitMap = new Map<string, string[]>();
    for (const kw of uniqueKeywords) {
      const res =
        kw.length >= 2
          ? await this.pool.query<{ memory_id: string; keyword: string }>(
              `SELECT k.memory_id, k.keyword
               FROM ai_memory_keywords k
               WHERE k.scope = $1 AND k.keyword >= $2 AND k.keyword < $3
                 AND EXISTS (
                   SELECT 1 FROM ai_memory_tags t
                   WHERE t.memory_id = k.memory_id AND t.scope = k.scope AND t.tag = ANY($4::text[])
                 )`,
              [scope, kw, `${kw}\u{10ffff}`, tags]
            )
          : await this.pool.query<{ memory_id: string; keyword: string }>(
              `SELECT k.memory_id, k.keyword
               FROM ai_memory_keywords k
               WHERE k.scope = $1 AND k.keyword = $2
                 AND EXISTS (
                   SELECT 1 FROM ai_memory_tags t
                   WHERE t.memory_id = k.memory_id AND t.scope = k.scope AND t.tag = ANY($3::text[])
                 )`,
              [scope, kw, tags]
            );
      for (const r of res.rows) {
        const arr = hitMap.get(r.memory_id) ?? [];
        if (!arr.includes(r.keyword)) arr.push(r.keyword);
        hitMap.set(r.memory_id, arr);
      }
    }
    if (hitMap.size === 0) return [];

    const candidateIds: string[] = [];
    const metaMap = new Map<string, { matched: string[]; exact: number; prefix: number }>();
    for (const [id, kws] of hitMap.entries()) {
      let exact = 0;
      let prefix = 0;
      const matched: string[] = [];
      for (const q of uniqueKeywords) {
        if (kws.includes(q)) {
          exact++;
          matched.push(q);
        } else if (q.length >= 2 && kws.some((k) => k.startsWith(q))) {
          prefix++;
          matched.push(q);
        }
      }
      if (matchMode === "all" && matched.length < uniqueKeywords.length) continue;
      if (matched.length > 0) {
        candidateIds.push(id);
        metaMap.set(id, { matched, exact, prefix });
      }
    }
    if (candidateIds.length === 0) return [];

    const params: unknown[] = [candidateIds, scope, now];
    const timeClause = cutoff !== undefined ? `AND created_at >= $${params.push(cutoff)}` : "";
    const res = await this.pool.query<RawPgMemoryRow>(
      `SELECT * FROM ai_memories
       WHERE id = ANY($1::text[]) AND scope = $2 AND status = 'active'
         AND (expires_at IS NULL OR expires_at > $3) ${timeClause}`,
      params
    );
    const tagMap = await this.batchLoadTags(res.rows.map((r) => r.id));
    return res.rows
      .map((row) => {
        const meta = metaMap.get(row.id)!;
        return {
          memory: toRecord(row, tagMap.get(row.id) ?? []),
          matchedKeywords: meta.matched,
          exactMatches: meta.exact,
          prefixMatches: meta.prefix,
        };
      })
      .sort((a, b) => {
        if (b.exactMatches !== a.exactMatches) return b.exactMatches - a.exactMatches;
        if (b.prefixMatches !== a.prefixMatches) return b.prefixMatches - a.prefixMatches;
        return b.memory.createdAt - a.memory.createdAt;
      })
      .slice(0, limit);
  }

  async queryByFTS(options: MemoryFTSQueryOptions): Promise<MemoryFTSQueryHit[]> {
    await this.init();
    const { scope, tags, query } = options;
    if (!tags.length || !query.trim()) return [];
    const limit = options.limit ?? 80;
    const now = options.now ?? Date.now();
    const cutoff =
      options.lookbackDays !== undefined ? now - options.lookbackDays * 86400_000 : undefined;

    const terms = extractQueryKeywords(query, { minLength: 2, maxLength: 32, maxCount: 16 });
    const tsQueryText = terms.length > 0 ? terms.join(" | ") : query.trim();

    try {
      const params: unknown[] = [tsQueryText, scope, now, tags];
      const timeClause = cutoff !== undefined ? `AND m.created_at >= $${params.push(cutoff)}` : "";
      params.push(limit);
      const res = await this.pool.query<RawPgMemoryRow & { rank_score: number | string }>(
        `SELECT m.*, ts_rank_cd(m.search_tsv, to_tsquery('simple', $1)) AS rank_score
         FROM ai_memories m
         WHERE m.search_tsv @@ to_tsquery('simple', $1)
           AND m.scope = $2 AND m.status = 'active'
           AND (m.expires_at IS NULL OR m.expires_at > $3)
           AND EXISTS (
             SELECT 1 FROM ai_memory_tags t
             WHERE t.memory_id = m.id AND t.scope = m.scope AND t.tag = ANY($4::text[])
           )
           ${timeClause}
         ORDER BY rank_score DESC, m.created_at DESC
         LIMIT $${params.length}`,
        params
      );
      const tagMap = await this.batchLoadTags(res.rows.map((r) => r.id));
      return res.rows.map((row) => ({
        memory: toRecord(row, tagMap.get(row.id) ?? []),
        bm25Score: Number(row.rank_score ?? 0),
      }));
    } catch {
      const escaped = query.trim().replace(/[%_\\]/g, "\\$&");
      const params: unknown[] = [`%${escaped}%`, scope, now, tags];
      const timeClause = cutoff !== undefined ? `AND m.created_at >= $${params.push(cutoff)}` : "";
      params.push(limit);
      const res = await this.pool.query<RawPgMemoryRow>(
        `SELECT m.* FROM ai_memories m
         WHERE m.summary ILIKE $1 ESCAPE '\\'
           AND m.scope = $2 AND m.status = 'active'
           AND (m.expires_at IS NULL OR m.expires_at > $3)
           AND EXISTS (
             SELECT 1 FROM ai_memory_tags t
             WHERE t.memory_id = m.id AND t.scope = m.scope AND t.tag = ANY($4::text[])
           )
           ${timeClause}
         ORDER BY m.created_at DESC LIMIT $${params.length}`,
        params
      );
      const tagMap = await this.batchLoadTags(res.rows.map((r) => r.id));
      return res.rows.map((row) => ({
        memory: toRecord(row, tagMap.get(row.id) ?? []),
        bm25Score: 1,
      }));
    }
  }

  async getKeywordDocumentFrequencies(
    scope: string,
    tags: string[],
    keywords: string[]
  ): Promise<KeywordDocFrequencyResult> {
    await this.init();
    const frequencies = new Map<string, number>();
    if (!tags.length) return { totalActiveMemories: 0, frequencies };
    const now = Date.now();
    const totalRes = await this.pool.query<{ cnt: number | string }>(
      `SELECT COUNT(DISTINCT t.memory_id) AS cnt
       FROM ai_memory_tags t
       JOIN ai_memories m ON m.id = t.memory_id
       WHERE t.scope = $1 AND t.tag = ANY($2::text[])
         AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > $3)`,
      [scope, tags, now]
    );
    const totalActiveMemories = Number(totalRes.rows[0]?.cnt ?? 0);
    if (totalActiveMemories === 0 || keywords.length === 0) {
      return { totalActiveMemories, frequencies };
    }
    const unique = Array.from(new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)));
    if (unique.length === 0) return { totalActiveMemories, frequencies };
    const res = await this.pool.query<{ keyword: string; doc_count: number | string }>(
      `SELECT k.keyword, COUNT(DISTINCT k.memory_id) AS doc_count
       FROM ai_memory_keywords k
       JOIN ai_memory_tags t ON t.memory_id = k.memory_id AND t.scope = k.scope
       JOIN ai_memories m ON m.id = k.memory_id
       WHERE k.scope = $1 AND k.keyword = ANY($2::text[])
         AND t.scope = $1 AND t.tag = ANY($3::text[])
         AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > $4)
       GROUP BY k.keyword`,
      [scope, unique, tags, now]
    );
    for (const r of res.rows) frequencies.set(r.keyword, Number(r.doc_count ?? 0));
    for (const kw of unique) if (!frequencies.has(kw)) frequencies.set(kw, 0);
    return { totalActiveMemories, frequencies };
  }

  async list(filter: MemoryListFilter = {}): Promise<MemoryRecord[]> {
    await this.init();
    const clauses: string[] = [];
    const params: unknown[] = [];
    let joinTags = false;

    if (filter.scope) clauses.push(`m.scope = $${params.push(filter.scope)}`);
    if (filter.tags && filter.tags.length > 0) {
      joinTags = true;
      clauses.push(`t.tag = ANY($${params.push(filter.tags)}::text[])`);
    }
    if (filter.status) {
      const s = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (s.length > 0) clauses.push(`m.status = ANY($${params.push(s)}::text[])`);
    }
    if (filter.kind) {
      const k = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
      if (k.length > 0) clauses.push(`m.kind = ANY($${params.push(k)}::text[])`);
    }
    if (filter.pinned !== undefined) clauses.push(`m.pinned = $${params.push(filter.pinned)}`);
    if (filter.since !== undefined) clauses.push(`m.created_at >= $${params.push(filter.since)}`);
    if (filter.until !== undefined) clauses.push(`m.created_at <= $${params.push(filter.until)}`);

    const from = joinTags
      ? `ai_memories m JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope`
      : `ai_memories m`;
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let sql = `SELECT DISTINCT m.* FROM ${from} ${where} ORDER BY m.created_at DESC`;
    if (filter.limit !== undefined && filter.limit >= 0) {
      sql += ` LIMIT $${params.push(filter.limit)}`;
      if (filter.offset !== undefined && filter.offset > 0) {
        sql += ` OFFSET $${params.push(filter.offset)}`;
      }
    }
    const res = await this.pool.query<RawPgMemoryRow>(sql, params);
    const tagMap = await this.batchLoadTags(res.rows.map((r) => r.id));
    return res.rows.map((r) => toRecord(r, tagMap.get(r.id) ?? []));
  }

  async listTags(scope?: string): Promise<MemoryTagSummary[]> {
    await this.init();
    const res = scope
      ? await this.pool.query<{
          scope: string;
          tag: string;
          count: number | string;
          active_count: number | string;
          pinned_count: number | string;
          last_updated_at: number | string;
        }>(
          `SELECT t.scope, t.tag,
                  COUNT(DISTINCT m.id) AS count,
                  COUNT(DISTINCT CASE WHEN m.status = 'active' THEN m.id END) AS active_count,
                  COUNT(DISTINCT CASE WHEN m.status = 'active' AND m.pinned THEN m.id END) AS pinned_count,
                  COALESCE(MAX(m.updated_at), 0) AS last_updated_at
           FROM ai_memory_tags t
           JOIN ai_memories m ON m.id = t.memory_id
           WHERE t.scope = $1
           GROUP BY t.scope, t.tag ORDER BY t.scope ASC, t.tag ASC`,
          [scope]
        )
      : await this.pool.query<{
          scope: string;
          tag: string;
          count: number | string;
          active_count: number | string;
          pinned_count: number | string;
          last_updated_at: number | string;
        }>(
          `SELECT t.scope, t.tag,
                  COUNT(DISTINCT m.id) AS count,
                  COUNT(DISTINCT CASE WHEN m.status = 'active' THEN m.id END) AS active_count,
                  COUNT(DISTINCT CASE WHEN m.status = 'active' AND m.pinned THEN m.id END) AS pinned_count,
                  COALESCE(MAX(m.updated_at), 0) AS last_updated_at
           FROM ai_memory_tags t
           JOIN ai_memories m ON m.id = t.memory_id
           GROUP BY t.scope, t.tag ORDER BY t.scope ASC, t.tag ASC`
        );
    return res.rows.map((r) => ({
      scope: r.scope,
      tag: r.tag,
      count: Number(r.count ?? 0),
      activeCount: Number(r.active_count ?? 0),
      pinnedCount: Number(r.pinned_count ?? 0),
      lastUpdatedAt: Number(r.last_updated_at ?? 0),
    }));
  }

  async getStats(scope?: string, tag?: string): Promise<MemoryStats> {
    await this.init();
    const params: unknown[] = [];
    let sql = `SELECT m.status, COUNT(DISTINCT m.id) AS cnt, SUM(CASE WHEN m.pinned THEN 1 ELSE 0 END) AS pinned_cnt, SUM(m.tokens) AS tok_sum
               FROM ai_memories m`;
    const conds: string[] = [];
    if (tag) {
      sql += ` JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope`;
      conds.push(`t.tag = $${params.push(tag)}`);
    }
    if (scope) conds.push(`m.scope = $${params.push(scope)}`);
    if (conds.length > 0) sql += ` WHERE ${conds.join(" AND ")}`;
    sql += ` GROUP BY m.status`;

    const res = await this.pool.query<{
      status: string;
      cnt: number | string;
      pinned_cnt: number | string;
      tok_sum: number | string;
    }>(sql, params);

    let totalMemories = 0;
    let activeMemories = 0;
    let supersededMemories = 0;
    let archivedMemories = 0;
    let deletedMemories = 0;
    let pinnedMemories = 0;
    let totalTokens = 0;
    for (const r of res.rows) {
      const n = Number(r.cnt ?? 0);
      totalMemories += n;
      if (r.status === "active") {
        activeMemories = n;
        totalTokens += Number(r.tok_sum ?? 0);
      } else if (r.status === "superseded") {
        supersededMemories = n;
      } else if (r.status === "archived") {
        archivedMemories = n;
      } else if (r.status === "deleted") {
        deletedMemories = n;
      }
      pinnedMemories += Number(r.pinned_cnt ?? 0);
    }
    const tags = await this.listTags(scope);
    return {
      totalMemories,
      activeMemories,
      supersededMemories,
      archivedMemories,
      deletedMemories,
      pinnedMemories,
      tagCount: tags.length,
      totalTokens,
    };
  }

  async recordHits(ids: string[], now: number = Date.now()): Promise<void> {
    if (!ids.length) return;
    await this.pool.query(
      `UPDATE ai_memories SET hit_count = hit_count + 1, last_accessed_at = $1 WHERE id = ANY($2::text[])`,
      [now, ids]
    );
  }

  async renameTag(scope: string, oldTag: string, newTag: string): Promise<number> {
    await this.init();
    if (oldTag === newTag) return 0;
    return this.withTransaction(async (client) => {
      const existing = await client.query<{ memory_id: string; created_at: number | string }>(
        `SELECT memory_id, created_at FROM ai_memory_tags WHERE scope = $1 AND tag = $2`,
        [scope, oldTag]
      );
      if (existing.rows.length === 0) return 0;
      for (const r of existing.rows) {
        await client.query(
          `INSERT INTO ai_memory_tags (memory_id, scope, tag, created_at)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [r.memory_id, scope, newTag, Number(r.created_at)]
        );
      }
      await client.query(`DELETE FROM ai_memory_tags WHERE scope = $1 AND tag = $2`, [
        scope,
        oldTag,
      ]);
      return existing.rows.length;
    });
  }

  async mergeTags(scope: string, sourceTags: string[], targetTag: string): Promise<number> {
    await this.init();
    const sources = Array.from(new Set(sourceTags)).filter((t) => t && t !== targetTag);
    if (sources.length === 0) return 0;
    return this.withTransaction(async (client) => {
      const existing = await client.query<{ memory_id: string; created_at: number | string }>(
        `SELECT memory_id, created_at FROM ai_memory_tags WHERE scope = $1 AND tag = ANY($2::text[])`,
        [scope, sources]
      );
      const affected = new Set<string>();
      for (const r of existing.rows) {
        await client.query(
          `INSERT INTO ai_memory_tags (memory_id, scope, tag, created_at)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [r.memory_id, scope, targetTag, Number(r.created_at)]
        );
        affected.add(r.memory_id);
      }
      await client.query(
        `DELETE FROM ai_memory_tags WHERE scope = $1 AND tag = ANY($2::text[])`,
        [scope, sources]
      );
      return affected.size;
    });
  }

  async clearTag(scope: string, tag: string, hardDelete: boolean = false): Promise<number> {
    await this.init();
    return this.withTransaction(async (client) => {
      const rows = await client.query<{ id: string }>(
        `SELECT m.id FROM ai_memories m
         JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
         WHERE t.scope = $1 AND t.tag = $2`,
        [scope, tag]
      );
      let affected = 0;
      for (const { id } of rows.rows) {
        const cnt = await client.query<{ cnt: number | string }>(
          `SELECT COUNT(*) AS cnt FROM ai_memory_tags WHERE memory_id = $1 AND scope = $2`,
          [id, scope]
        );
        if (Number(cnt.rows[0]?.cnt ?? 0) > 1) {
          await client.query(
            `DELETE FROM ai_memory_tags WHERE memory_id = $1 AND scope = $2 AND tag = $3`,
            [id, scope, tag]
          );
        } else if (hardDelete) {
          await client.query(`DELETE FROM ai_memories WHERE id = $1`, [id]);
        } else {
          await client.query(
            `UPDATE ai_memories SET status = 'deleted', updated_at = $1 WHERE id = $2`,
            [Date.now(), id]
          );
        }
        affected++;
      }
      return affected;
    });
  }

  async pruneTag(scope: string, tag: string, maxEntries: number): Promise<MemoryPruneResult> {
    await this.init();
    const safeMax = Math.max(0, maxEntries);
    return this.withTransaction(async (client) => {
      const totalRes = await client.query<{ cnt: number | string }>(
        `SELECT COUNT(DISTINCT m.id) AS cnt
         FROM ai_memories m
         JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
         WHERE m.scope = $1 AND t.tag = $2 AND m.status = 'active'`,
        [scope, tag]
      );
      const excess = Number(totalRes.rows[0]?.cnt ?? 0) - safeMax;
      if (excess <= 0) return { archivedIds: [] };

      const candidates = await client.query<{ id: string }>(
        `SELECT m.id FROM ai_memories m
         JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
         WHERE m.scope = $1 AND t.tag = $2 AND m.status = 'active' AND m.pinned = FALSE
         GROUP BY m.id
         ORDER BY m.importance ASC, m.hit_count ASC, COALESCE(m.last_accessed_at, m.updated_at, m.created_at) ASC
         LIMIT $3`,
        [scope, tag, excess]
      );
      const now = Date.now();
      const archivedIds: string[] = [];
      for (const { id } of candidates.rows) {
        await client.query(
          `UPDATE ai_memories SET status = 'archived', updated_at = $1 WHERE id = $2`,
          [now, id]
        );
        await client.query(
          `INSERT INTO ai_memory_events (memory_id, scope, action, detail, created_at)
           VALUES ($1,$2,'prune',$3,$4)`,
          [id, scope, `Auto-pruned tag "${tag}" exceeding maxEntries=${safeMax}`, now]
        );
        archivedIds.push(id);
      }
      return { archivedIds };
    });
  }

  async logEvent(
    memoryId: string,
    scope: string,
    action: MemoryEventAction,
    detail?: string
  ): Promise<void> {
    await this.init();
    await this.pool.query(
      `INSERT INTO ai_memory_events (memory_id, scope, action, detail, created_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [memoryId, scope, action, detail ?? null, Date.now()]
    );
  }

  async getEvents(memoryId: string): Promise<MemoryEvent[]> {
    await this.init();
    const res = await this.pool.query<{
      id: number | string;
      memory_id: string;
      scope: string;
      action: string;
      detail: string | null;
      created_at: number | string;
    }>(
      `SELECT id, memory_id, scope, action, detail, created_at
       FROM ai_memory_events WHERE memory_id = $1 ORDER BY created_at DESC, id DESC`,
      [memoryId]
    );
    return res.rows.map((r) => ({
      id: Number(r.id),
      memoryId: r.memory_id,
      scope: r.scope,
      action: r.action as MemoryEventAction,
      detail: r.detail ?? undefined,
      createdAt: Number(r.created_at),
    }));
  }

  async pruneEvents(options: { olderThanMs?: number; maxEvents?: number } = {}): Promise<number> {
    await this.init();
    let deleted = 0;
    if (options.olderThanMs !== undefined) {
      const res = await this.pool.query(`DELETE FROM ai_memory_events WHERE created_at < $1`, [
        options.olderThanMs,
      ]);
      deleted += Number(res.rowCount ?? 0);
    }
    if (options.maxEvents !== undefined && Number.isFinite(options.maxEvents)) {
      const keep = Math.max(0, Math.floor(options.maxEvents));
      const res = await this.pool.query(
        `DELETE FROM ai_memory_events
         WHERE id NOT IN (SELECT id FROM ai_memory_events ORDER BY id DESC LIMIT $1)`,
        [keep]
      );
      deleted += Number(res.rowCount ?? 0);
    }
    return deleted;
  }

  async rebuildFTS(): Promise<void> {
    // PostgreSQL generated `search_tsv` column stays automatically synchronized
  }

  close(): void {
    // Pool lifecycle is managed by the caller
  }
}
