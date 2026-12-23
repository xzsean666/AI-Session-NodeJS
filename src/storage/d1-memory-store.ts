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
import type { D1LikeDatabase, D1LikePreparedStatement } from "./d1-storage.js";
import type {
  IMemoryStorage,
  MemoryFTSQueryHit,
  MemoryFTSQueryOptions,
  MemoryKeywordQueryHit,
  MemoryKeywordQueryOptions,
  MemoryPruneResult,
} from "./memory-storage-interface.js";

interface RawD1MemoryRow {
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

function generateId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (typeof g.crypto?.randomUUID === "function") {
    return `mem_${g.crypto.randomUUID()}`;
  }
  return `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function buildFtsKeywordsText(summary: string, keywords: string[]): string {
  const extra = extractQueryKeywords(summary, { minLength: 2, maxLength: 32, maxCount: 40 });
  return Array.from(new Set([...keywords, ...extra])).join(" ");
}

function sanitizeFtsTokens(query: string): string[] {
  const cleaned = query.replace(/["'^*()\-:+{}[\]]/g, " ").trim();
  if (!cleaned) return [];
  const set = new Set<string>(
    extractQueryKeywords(cleaned, { minLength: 2, maxLength: 32, maxCount: 24 })
  );
  for (const w of cleaned.split(/[\s,，.。!！?？;；:：、/\\]+/)) {
    const t = w.trim().toLowerCase();
    if (t.length >= 2) set.add(t);
  }
  return Array.from(set)
    .filter((w) => !/^(and|or|not|near)$/i.test(w))
    .slice(0, 20);
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  if (!raw || raw === "{}") return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && Object.keys(parsed).length > 0
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function toRecord(row: RawD1MemoryRow, tags: string[]): MemoryRecord {
  return {
    id: row.id,
    scope: row.scope,
    tags,
    summary: row.summary,
    kind: row.kind as MemoryKind,
    importance: Number(row.importance),
    pinned: Number(row.pinned) === 1,
    status: row.status as MemoryStatus,
    supersedesId: row.supersedes_id ?? undefined,
    contentHash: row.content_hash,
    tokens: Number(row.tokens),
    sourceUserId: row.source_user_id ?? undefined,
    sourceSessionId: row.source_session_id ?? undefined,
    sourceMsgId: row.source_msg_id ?? undefined,
    keywords: parseJsonArray(row.keywords_json),
    metadata: parseJsonObject(row.metadata_json),
    hitCount: Number(row.hit_count),
    lastAccessedAt: row.last_accessed_at ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Zero-dependency, runtime-agnostic Cloudflare D1 persistent memory store implementing `IMemoryStorage`.
 * Exported from both `ai-session` and `ai-session/core` for Edge/Workers deployments.
 *
 * Mirrors `SQLiteMemoryStorage` v3 tables (`ai_memories`, `ai_memory_tags`, `ai_memory_keywords`,
 * `ai_memory_events`, and optional `ai_memories_fts` with automatic `LIKE` fallback).
 */
export class D1MemoryStorage implements IMemoryStorage {
  private readonly db: D1LikeDatabase;
  private hasFTS5 = false;
  private initialized = false;

  constructor(db: D1LikeDatabase) {
    this.db = db;
  }

  supportsFTS5(): boolean {
    return this.hasFTS5;
  }

  private async runStatements(stmts: D1LikePreparedStatement[]): Promise<void> {
    if (stmts.length === 0) return;
    if (typeof this.db.batch === "function") {
      await this.db.batch(stmts);
      return;
    }
    for (const stmt of stmts) {
      await stmt.run();
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    const ddl = [
      `CREATE TABLE IF NOT EXISTS ai_memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        summary TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact',
        importance REAL NOT NULL DEFAULT 0.5,
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        supersedes_id TEXT,
        content_hash TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        source_user_id TEXT,
        source_session_id TEXT,
        source_msg_id TEXT,
        keywords_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memories_scope_status_time
        ON ai_memories(scope, status, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_memories_scope_hash
        ON ai_memories(scope, content_hash)`,
      `CREATE TABLE IF NOT EXISTS ai_memory_tags (
        memory_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        tag TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (memory_id, scope, tag),
        FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memory_tags_lookup
        ON ai_memory_tags(scope, tag, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS ai_memory_keywords (
        memory_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        keyword TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (memory_id, scope, keyword),
        FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memory_keywords_lookup
        ON ai_memory_keywords(scope, keyword, memory_id)`,
      `CREATE TABLE IF NOT EXISTS ai_memory_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memory_events_mid
        ON ai_memory_events(memory_id, created_at DESC)`,
    ];

    if (typeof this.db.exec === "function") {
      await this.db.exec(ddl.join(";\n") + ";");
    } else {
      for (const sql of ddl) {
        await this.db.prepare(sql).run();
      }
    }

    try {
      await this.db
        .prepare(
          `CREATE VIRTUAL TABLE IF NOT EXISTS ai_memories_fts USING fts5(
            summary,
            keywords_text,
            memory_id UNINDEXED,
            scope UNINDEXED
          )`
        )
        .run();
      this.hasFTS5 = true;
    } catch {
      this.hasFTS5 = false;
    }

    this.initialized = true;
  }

  private async batchLoadTags(ids: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (ids.length === 0) return map;
    const BATCH = 100;
    for (let i = 0; i < ids.length; i += BATCH) {
      const slice = ids.slice(i, i + BATCH);
      const ph = slice.map(() => "?").join(", ");
      const { results } = await this.db
        .prepare(
          `SELECT memory_id, tag FROM ai_memory_tags WHERE memory_id IN (${ph}) ORDER BY tag ASC`
        )
        .bind(...slice)
        .all<{ memory_id: string; tag: string }>();
      for (const r of results) {
        const arr = map.get(r.memory_id) ?? [];
        arr.push(r.tag);
        map.set(r.memory_id, arr);
      }
    }
    return map;
  }

  private async syncFtsRow(
    id: string,
    scope: string,
    summary: string,
    keywords: string[],
    status: MemoryStatus
  ): Promise<void> {
    if (!this.hasFTS5) return;
    try {
      const row = await this.db
        .prepare(`SELECT rowid AS rid FROM ai_memories WHERE id = ?`)
        .bind(id)
        .first<{ rid: number }>();
      if (!row) return;
      const stmts: D1LikePreparedStatement[] = [
        this.db.prepare(`DELETE FROM ai_memories_fts WHERE rowid = ?`).bind(row.rid),
      ];
      if (status === "active") {
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO ai_memories_fts (rowid, summary, keywords_text, memory_id, scope)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(row.rid, summary, buildFtsKeywordsText(summary, keywords), id, scope)
        );
      }
      await this.runStatements(stmts);
    } catch {
      // ignore FTS sync failures
    }
  }

  private async deleteFtsById(id: string): Promise<void> {
    if (!this.hasFTS5) return;
    try {
      await this.db
        .prepare(
          `DELETE FROM ai_memories_fts WHERE rowid = (SELECT rowid FROM ai_memories WHERE id = ?)`
        )
        .bind(id)
        .run();
    } catch {
      // ignore
    }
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

    const stmts: D1LikePreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO ai_memories (
            id, scope, summary, kind, importance, pinned, status, supersedes_id,
            content_hash, tokens, source_user_id, source_session_id, source_msg_id,
            keywords_json, metadata_json, hit_count, last_accessed_at, expires_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`
        )
        .bind(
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
          JSON.stringify(keywords),
          JSON.stringify(input.metadata ?? {}),
          input.expiresAt ?? null,
          createdAt,
          updatedAt
        ),
    ];

    for (const tag of tags) {
      stmts.push(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)`
          )
          .bind(id, input.scope, tag, createdAt)
      );
    }
    for (const kw of keywords) {
      stmts.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO ai_memory_keywords (memory_id, scope, keyword, weight) VALUES (?, ?, ?, 1.0)`
          )
          .bind(id, input.scope, kw)
      );
    }

    await this.runStatements(stmts);
    await this.syncFtsRow(id, input.scope, input.summary, keywords, status);
    return (await this.getById(id))!;
  }

  async getById(id: string): Promise<MemoryRecord | null> {
    await this.init();
    const row = await this.db
      .prepare(`SELECT * FROM ai_memories WHERE id = ?`)
      .bind(id)
      .first<RawD1MemoryRow>();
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

    const stmts: D1LikePreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE ai_memories
           SET summary = ?, kind = ?, importance = ?, pinned = ?, status = ?,
               supersedes_id = ?, content_hash = ?, tokens = ?, keywords_json = ?,
               metadata_json = ?, expires_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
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
        ),
    ];

    if (patch.tags !== undefined) {
      stmts.push(this.db.prepare(`DELETE FROM ai_memory_tags WHERE memory_id = ?`).bind(id));
      for (const tag of tags) {
        stmts.push(
          this.db
            .prepare(
              `INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)`
            )
            .bind(id, existing.scope, tag, existing.createdAt)
        );
      }
    }

    if (patch.keywords !== undefined) {
      stmts.push(this.db.prepare(`DELETE FROM ai_memory_keywords WHERE memory_id = ?`).bind(id));
      for (const kw of keywords) {
        stmts.push(
          this.db
            .prepare(
              `INSERT OR REPLACE INTO ai_memory_keywords (memory_id, scope, keyword, weight) VALUES (?, ?, ?, 1.0)`
            )
            .bind(id, existing.scope, kw)
        );
      }
    }

    await this.runStatements(stmts);
    if (patch.summary !== undefined || patch.keywords !== undefined || patch.status !== undefined) {
      await this.syncFtsRow(id, existing.scope, summary, keywords, status);
    }
    return this.getById(id);
  }

  async delete(id: string, hardDelete: boolean = false): Promise<boolean> {
    const existing = await this.getById(id);
    if (!existing) return false;
    if (hardDelete) {
      await this.deleteFtsById(id);
      await this.db.prepare(`DELETE FROM ai_memories WHERE id = ?`).bind(id).run();
      return true;
    }
    return (await this.update(id, { status: "deleted" })) !== null;
  }

  async findByContentHash(scope: string, contentHash: string): Promise<MemoryRecord | null> {
    await this.init();
    const row = await this.db
      .prepare(
        `SELECT * FROM ai_memories
         WHERE scope = ? AND content_hash = ? AND status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT 1`
      )
      .bind(scope, contentHash, Date.now())
      .first<RawD1MemoryRow>();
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
    const row = contentHash
      ? await this.db
          .prepare(
            `SELECT * FROM ai_memories WHERE scope = ? AND source_msg_id = ? AND content_hash = ? LIMIT 1`
          )
          .bind(scope, sourceMsgId, contentHash)
          .first<RawD1MemoryRow>()
      : await this.db
          .prepare(
            `SELECT * FROM ai_memories WHERE scope = ? AND source_msg_id = ? ORDER BY created_at DESC LIMIT 1`
          )
          .bind(scope, sourceMsgId)
          .first<RawD1MemoryRow>();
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
    const tagPh = tags.map(() => "?").join(", ");

    const hitMap = new Map<string, string[]>();
    for (const kw of uniqueKeywords) {
      const { results } =
        kw.length >= 2
          ? await this.db
              .prepare(
                `SELECT k.memory_id, k.keyword
                 FROM ai_memory_keywords k
                 WHERE k.scope = ? AND k.keyword >= ? AND k.keyword < ?
                   AND EXISTS (SELECT 1 FROM ai_memory_tags t WHERE t.memory_id = k.memory_id AND t.scope = k.scope AND t.tag IN (${tagPh}))`
              )
              .bind(scope, kw, `${kw}\u{10ffff}`, ...tags)
              .all<{ memory_id: string; keyword: string }>()
          : await this.db
              .prepare(
                `SELECT k.memory_id, k.keyword
                 FROM ai_memory_keywords k
                 WHERE k.scope = ? AND k.keyword = ?
                   AND EXISTS (SELECT 1 FROM ai_memory_tags t WHERE t.memory_id = k.memory_id AND t.scope = k.scope AND t.tag IN (${tagPh}))`
              )
              .bind(scope, kw, ...tags)
              .all<{ memory_id: string; keyword: string }>();

      for (const r of results) {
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

    const rows: RawD1MemoryRow[] = [];
    const timeClause = cutoff !== undefined ? "AND created_at >= ?" : "";
    for (let i = 0; i < candidateIds.length; i += 100) {
      const slice = candidateIds.slice(i, i + 100);
      const ph = slice.map(() => "?").join(", ");
      const params: unknown[] = [...slice, scope, now];
      if (cutoff !== undefined) params.push(cutoff);
      const { results } = await this.db
        .prepare(
          `SELECT * FROM ai_memories
           WHERE id IN (${ph}) AND scope = ? AND status = 'active'
             AND (expires_at IS NULL OR expires_at > ?) ${timeClause}`
        )
        .bind(...params)
        .all<RawD1MemoryRow>();
      rows.push(...results);
    }

    const tagMap = await this.batchLoadTags(rows.map((r) => r.id));
    return rows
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
    if (!this.hasFTS5) return [];
    const { scope, tags, query } = options;
    if (!tags.length || !query.trim()) return [];
    const words = sanitizeFtsTokens(query);
    if (words.length === 0) return [];

    const ftsMatch = words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" OR ");
    const limit = options.limit ?? 80;
    const now = options.now ?? Date.now();
    const cutoff =
      options.lookbackDays !== undefined ? now - options.lookbackDays * 86400_000 : undefined;
    const tagPh = tags.map(() => "?").join(", ");
    const timeClause = cutoff !== undefined ? "AND m.created_at >= ?" : "";

    try {
      const params: unknown[] = [ftsMatch, scope, now, ...tags];
      if (cutoff !== undefined) params.push(cutoff);
      params.push(limit);

      const { results } = await this.db
        .prepare(
          `SELECT m.*, bm25(ai_memories_fts) AS rank_score
           FROM ai_memories_fts f
           JOIN ai_memories m ON m.rowid = f.rowid
           WHERE ai_memories_fts MATCH ?
             AND m.scope = ?
             AND m.status = 'active'
             AND (m.expires_at IS NULL OR m.expires_at > ?)
             AND EXISTS (
               SELECT 1 FROM ai_memory_tags t
               WHERE t.memory_id = m.id AND t.scope = m.scope AND t.tag IN (${tagPh})
             )
             ${timeClause}
           ORDER BY rank_score ASC, m.created_at DESC
           LIMIT ?`
        )
        .bind(...params)
        .all<RawD1MemoryRow & { rank_score: number }>();

      if (results.length > 0) {
        const tagMap = await this.batchLoadTags(results.map((r) => r.id));
        return results.map((row) => ({
          memory: toRecord(row, tagMap.get(row.id) ?? []),
          bm25Score: Number.isFinite(row.rank_score) ? -row.rank_score : 0,
        }));
      }
      return [];
    } catch {
      // Fallback LIKE search if FTS5 query fails on a restricted D1 runtime
      const likeConds = words.map(() => "m.summary LIKE ? ESCAPE '\\'").join(" OR ");
      const likeParams = words.map((w) => `%${escapeLike(w)}%`);
      const params: unknown[] = [...likeParams, scope, now, ...tags];
      if (cutoff !== undefined) params.push(cutoff);
      params.push(limit);
      const { results } = await this.db
        .prepare(
          `SELECT m.* FROM ai_memories m
           WHERE (${likeConds})
             AND m.scope = ? AND m.status = 'active'
             AND (m.expires_at IS NULL OR m.expires_at > ?)
             AND EXISTS (
               SELECT 1 FROM ai_memory_tags t
               WHERE t.memory_id = m.id AND t.scope = m.scope AND t.tag IN (${tagPh})
             )
             ${timeClause}
           ORDER BY m.created_at DESC LIMIT ?`
        )
        .bind(...params)
        .all<RawD1MemoryRow>();
      const tagMap = await this.batchLoadTags(results.map((r) => r.id));
      return results.map((row) => ({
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
    const tagPh = tags.map(() => "?").join(", ");
    const totalRow = await this.db
      .prepare(
        `SELECT COUNT(DISTINCT t.memory_id) AS cnt
         FROM ai_memory_tags t
         JOIN ai_memories m ON m.id = t.memory_id
         WHERE t.scope = ? AND t.tag IN (${tagPh})
           AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > ?)`
      )
      .bind(scope, ...tags, now)
      .first<{ cnt: number }>();

    const totalActiveMemories = Number(totalRow?.cnt ?? 0);
    if (totalActiveMemories === 0 || keywords.length === 0) {
      return { totalActiveMemories, frequencies };
    }

    const unique = Array.from(new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)));
    if (unique.length === 0) return { totalActiveMemories, frequencies };
    const kwPh = unique.map(() => "?").join(", ");
    const { results } = await this.db
      .prepare(
        `SELECT k.keyword, COUNT(DISTINCT k.memory_id) AS doc_count
         FROM ai_memory_keywords k
         JOIN ai_memory_tags t ON t.memory_id = k.memory_id AND t.scope = k.scope
         JOIN ai_memories m ON m.id = k.memory_id
         WHERE k.scope = ? AND k.keyword IN (${kwPh})
           AND t.scope = ? AND t.tag IN (${tagPh})
           AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > ?)
         GROUP BY k.keyword`
      )
      .bind(scope, ...unique, scope, ...tags, now)
      .all<{ keyword: string; doc_count: number }>();

    for (const r of results) frequencies.set(r.keyword, Number(r.doc_count ?? 0));
    for (const kw of unique) if (!frequencies.has(kw)) frequencies.set(kw, 0);
    return { totalActiveMemories, frequencies };
  }

  async list(filter: MemoryListFilter = {}): Promise<MemoryRecord[]> {
    await this.init();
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

    const from = joinTags
      ? `ai_memories m JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope`
      : `ai_memories m`;
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let sql = `SELECT DISTINCT m.* FROM ${from} ${where} ORDER BY m.created_at DESC`;
    if (filter.limit !== undefined && filter.limit >= 0) {
      sql += ` LIMIT ?`;
      params.push(filter.limit);
      if (filter.offset !== undefined && filter.offset > 0) {
        sql += ` OFFSET ?`;
        params.push(filter.offset);
      }
    }
    const { results } = await this.db.prepare(sql).bind(...params).all<RawD1MemoryRow>();
    const tagMap = await this.batchLoadTags(results.map((r) => r.id));
    return results.map((r) => toRecord(r, tagMap.get(r.id) ?? []));
  }

  async listTags(scope?: string): Promise<MemoryTagSummary[]> {
    await this.init();
    const sql = scope
      ? `SELECT t.scope, t.tag,
                COUNT(DISTINCT m.id) AS count,
                COUNT(DISTINCT CASE WHEN m.status = 'active' THEN m.id END) AS active_count,
                COUNT(DISTINCT CASE WHEN m.status = 'active' AND m.pinned = 1 THEN m.id END) AS pinned_count,
                COALESCE(MAX(m.updated_at), 0) AS last_updated_at
         FROM ai_memory_tags t
         JOIN ai_memories m ON m.id = t.memory_id
         WHERE t.scope = ?
         GROUP BY t.scope, t.tag
         ORDER BY t.scope ASC, t.tag ASC`
      : `SELECT t.scope, t.tag,
                COUNT(DISTINCT m.id) AS count,
                COUNT(DISTINCT CASE WHEN m.status = 'active' THEN m.id END) AS active_count,
                COUNT(DISTINCT CASE WHEN m.status = 'active' AND m.pinned = 1 THEN m.id END) AS pinned_count,
                COALESCE(MAX(m.updated_at), 0) AS last_updated_at
         FROM ai_memory_tags t
         JOIN ai_memories m ON m.id = t.memory_id
         GROUP BY t.scope, t.tag
         ORDER BY t.scope ASC, t.tag ASC`;
    const stmt = scope ? this.db.prepare(sql).bind(scope) : this.db.prepare(sql);
    const { results } = await stmt.all<{
      scope: string;
      tag: string;
      count: number;
      active_count: number;
      pinned_count: number;
      last_updated_at: number;
    }>();
    return results.map((r) => ({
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
    let sql = `SELECT m.status, COUNT(DISTINCT m.id) AS cnt, SUM(CASE WHEN m.pinned = 1 THEN 1 ELSE 0 END) AS pinned_cnt, SUM(m.tokens) AS tok_sum
               FROM ai_memories m`;
    const conds: string[] = [];
    if (tag) {
      sql += ` JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope`;
      conds.push("t.tag = ?");
      params.push(tag);
    }
    if (scope) {
      conds.push("m.scope = ?");
      params.push(scope);
    }
    if (conds.length > 0) sql += ` WHERE ${conds.join(" AND ")}`;
    sql += ` GROUP BY m.status`;

    const { results } = await this.db
      .prepare(sql)
      .bind(...params)
      .all<{ status: string; cnt: number; pinned_cnt: number; tok_sum: number }>();

    let totalMemories = 0;
    let activeMemories = 0;
    let supersededMemories = 0;
    let archivedMemories = 0;
    let deletedMemories = 0;
    let pinnedMemories = 0;
    let totalTokens = 0;
    for (const r of results) {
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
    await this.runStatements(
      ids.map((id) =>
        this.db
          .prepare(
            `UPDATE ai_memories SET hit_count = hit_count + 1, last_accessed_at = ? WHERE id = ?`
          )
          .bind(now, id)
      )
    );
  }

  async renameTag(scope: string, oldTag: string, newTag: string): Promise<number> {
    await this.init();
    if (oldTag === newTag) return 0;
    const { results } = await this.db
      .prepare(`SELECT memory_id, created_at FROM ai_memory_tags WHERE scope = ? AND tag = ?`)
      .bind(scope, oldTag)
      .all<{ memory_id: string; created_at: number }>();
    if (results.length === 0) return 0;
    const stmts: D1LikePreparedStatement[] = results.map((r) =>
      this.db
        .prepare(
          `INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)`
        )
        .bind(r.memory_id, scope, newTag, r.created_at)
    );
    stmts.push(
      this.db.prepare(`DELETE FROM ai_memory_tags WHERE scope = ? AND tag = ?`).bind(scope, oldTag)
    );
    await this.runStatements(stmts);
    return results.length;
  }

  async mergeTags(scope: string, sourceTags: string[], targetTag: string): Promise<number> {
    await this.init();
    const sources = Array.from(new Set(sourceTags)).filter((t) => t && t !== targetTag);
    if (sources.length === 0) return 0;
    const affected = new Set<string>();
    const stmts: D1LikePreparedStatement[] = [];
    for (const src of sources) {
      const { results } = await this.db
        .prepare(`SELECT memory_id, created_at FROM ai_memory_tags WHERE scope = ? AND tag = ?`)
        .bind(scope, src)
        .all<{ memory_id: string; created_at: number }>();
      for (const r of results) {
        stmts.push(
          this.db
            .prepare(
              `INSERT OR IGNORE INTO ai_memory_tags (memory_id, scope, tag, created_at) VALUES (?, ?, ?, ?)`
            )
            .bind(r.memory_id, scope, targetTag, r.created_at)
        );
        affected.add(r.memory_id);
      }
      stmts.push(
        this.db.prepare(`DELETE FROM ai_memory_tags WHERE scope = ? AND tag = ?`).bind(scope, src)
      );
    }
    await this.runStatements(stmts);
    return affected.size;
  }

  async clearTag(scope: string, tag: string, hardDelete: boolean = false): Promise<number> {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT m.id FROM ai_memories m
         JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
         WHERE t.scope = ? AND t.tag = ?`
      )
      .bind(scope, tag)
      .all<{ id: string }>();
    let affected = 0;
    for (const { id } of results) {
      const cnt = await this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ai_memory_tags WHERE memory_id = ? AND scope = ?`)
        .bind(id, scope)
        .first<{ cnt: number }>();
      if (Number(cnt?.cnt ?? 0) > 1) {
        await this.db
          .prepare(`DELETE FROM ai_memory_tags WHERE memory_id = ? AND scope = ? AND tag = ?`)
          .bind(id, scope, tag)
          .run();
      } else if (hardDelete) {
        await this.deleteFtsById(id);
        await this.db.prepare(`DELETE FROM ai_memories WHERE id = ?`).bind(id).run();
      } else {
        await this.db
          .prepare(`UPDATE ai_memories SET status = 'deleted', updated_at = ? WHERE id = ?`)
          .bind(Date.now(), id)
          .run();
        await this.deleteFtsById(id);
      }
      affected++;
    }
    return affected;
  }

  async pruneTag(scope: string, tag: string, maxEntries: number): Promise<MemoryPruneResult> {
    await this.init();
    const safeMax = Math.max(0, maxEntries);
    const totalRow = await this.db
      .prepare(
        `SELECT COUNT(DISTINCT m.id) AS cnt
         FROM ai_memories m
         JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
         WHERE m.scope = ? AND t.tag = ? AND m.status = 'active'`
      )
      .bind(scope, tag)
      .first<{ cnt: number }>();
    const excess = Number(totalRow?.cnt ?? 0) - safeMax;
    if (excess <= 0) return { archivedIds: [] };

    const { results } = await this.db
      .prepare(
        `SELECT m.id FROM ai_memories m
         JOIN ai_memory_tags t ON t.memory_id = m.id AND t.scope = m.scope
         WHERE m.scope = ? AND t.tag = ? AND m.status = 'active' AND m.pinned = 0
         GROUP BY m.id
         ORDER BY m.importance ASC, m.hit_count ASC, COALESCE(m.last_accessed_at, m.updated_at, m.created_at) ASC
         LIMIT ?`
      )
      .bind(scope, tag, excess)
      .all<{ id: string }>();

    const now = Date.now();
    const archivedIds: string[] = [];
    for (const { id } of results) {
      await this.db
        .prepare(`UPDATE ai_memories SET status = 'archived', updated_at = ? WHERE id = ?`)
        .bind(now, id)
        .run();
      await this.deleteFtsById(id);
      await this.logEvent(id, scope, "prune", `Auto-pruned tag "${tag}" exceeding maxEntries=${safeMax}`);
      archivedIds.push(id);
    }
    return { archivedIds };
  }

  async logEvent(
    memoryId: string,
    scope: string,
    action: MemoryEventAction,
    detail?: string
  ): Promise<void> {
    await this.init();
    await this.db
      .prepare(
        `INSERT INTO ai_memory_events (memory_id, scope, action, detail, created_at) VALUES (?, ?, ?, ?, ?)`
      )
      .bind(memoryId, scope, action, detail ?? null, Date.now())
      .run();
  }

  async getEvents(memoryId: string): Promise<MemoryEvent[]> {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT id, memory_id, scope, action, detail, created_at
         FROM ai_memory_events WHERE memory_id = ? ORDER BY created_at DESC, id DESC`
      )
      .bind(memoryId)
      .all<{
        id: number;
        memory_id: string;
        scope: string;
        action: string;
        detail: string | null;
        created_at: number;
      }>();
    return results.map((r) => ({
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
      const res = await this.db
        .prepare(`DELETE FROM ai_memory_events WHERE created_at < ?`)
        .bind(options.olderThanMs)
        .run();
      deleted += Number(res.meta?.changes ?? 0);
    }
    if (options.maxEvents !== undefined && Number.isFinite(options.maxEvents)) {
      const keep = Math.max(0, Math.floor(options.maxEvents));
      const res = await this.db
        .prepare(
          `DELETE FROM ai_memory_events
           WHERE id NOT IN (SELECT id FROM ai_memory_events ORDER BY id DESC LIMIT ?)`
        )
        .bind(keep)
        .run();
      deleted += Number(res.meta?.changes ?? 0);
    }
    return deleted;
  }

  async rebuildFTS(): Promise<void> {
    await this.init();
    if (!this.hasFTS5) return;
    await this.db.prepare(`DELETE FROM ai_memories_fts`).run();
    const { results } = await this.db
      .prepare(
        `SELECT rowid AS rid, id, scope, summary, keywords_json FROM ai_memories WHERE status = 'active'`
      )
      .all<{ rid: number; id: string; scope: string; summary: string; keywords_json: string }>();
    const stmts = results.map((r) =>
      this.db
        .prepare(
          `INSERT INTO ai_memories_fts (rowid, summary, keywords_text, memory_id, scope)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(r.rid, r.summary, buildFtsKeywordsText(r.summary, parseJsonArray(r.keywords_json)), r.id, r.scope)
    );
    await this.runStatements(stmts);
  }

  close(): void {
    // D1 bindings are managed by the Workers runtime
  }
}
