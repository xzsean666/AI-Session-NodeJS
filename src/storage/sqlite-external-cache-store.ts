import {
  DEFAULT_EXTERNAL_CACHE_DEFAULTS,
  type ExternalCacheEntry,
  type ExternalCacheFreshness,
  type ExternalCacheSourceKind,
  type ExternalCacheSourceRef,
  type ExternalCacheStats,
  type ExternalCacheWriteInput,
  type PersistedExternalCacheVolatility,
  type ScoredExternalCacheEntry,
} from "../types/external-cache.js";
import {
  areEntriesCompatibleForMerge,
  buildExternalCacheFtsMatchQuery,
  buildExternalCacheSearchText,
  computeExternalCacheRelevance,
  computeUrlOverlap,
  dedupeSources,
  generateExternalCacheId,
  getExternalCacheFreshness,
  mergeAliases,
  normalizeCacheQuery,
} from "../knowledge/external-cache-utils.js";
import type { IExternalCacheStore } from "./external-cache-store-interface.js";
import {
  applySQLitePragmas,
  MAX_CACHED_STATEMENTS,
  normalizeFtsTokenizer,
  openSQLiteDatabase,
  optimizeSQLite,
  runInTransaction,
  StatementCache,
  type SQLiteFtsTokenizer,
} from "./sqlite-utils.js";

export const EXTERNAL_CACHE_SCHEMA_VERSION = 2;

interface ExternalCacheRow {
  rowid?: number;
  id: string;
  source_kind: string;
  source_name: string;
  cache_key: string | null;
  normalized_query: string;
  topic: string | null;
  subject: string | null;
  aliases_json: string;
  summary: string;
  facts_json: string;
  raw_result: string | null;
  sources_json: string;
  search_text: string;
  index_for_rag: number;
  volatility: string;
  published_at: number | null;
  fetched_at: number;
  soft_expires_at: number;
  hard_expires_at: number;
  content_hash: string;
  hit_count: number;
  last_accessed_at: number;
  rank?: number;
}

function safeParseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapRow(row: ExternalCacheRow): ExternalCacheEntry {
  return {
    id: row.id,
    sourceKind: row.source_kind as ExternalCacheSourceKind,
    sourceName: row.source_name,
    cacheKey: row.cache_key ?? undefined,
    normalizedQuery: row.normalized_query,
    topic: row.topic ?? undefined,
    subject: row.subject ?? undefined,
    aliases: safeParseJsonArray<string>(row.aliases_json),
    summary: row.summary,
    facts: safeParseJsonArray<string>(row.facts_json),
    rawResult: row.raw_result ?? undefined,
    sources: safeParseJsonArray<ExternalCacheSourceRef>(row.sources_json),
    indexForRag: Boolean(row.index_for_rag),
    volatility: row.volatility as PersistedExternalCacheVolatility,
    publishedAt: row.published_at !== null && row.published_at !== undefined ? Number(row.published_at) : undefined,
    fetchedAt: Number(row.fetched_at),
    softExpiresAt: Number(row.soft_expires_at),
    hardExpiresAt: Number(row.hard_expires_at),
    contentHash: row.content_hash,
    hitCount: Number(row.hit_count ?? 0),
    lastAccessedAt: Number(row.last_accessed_at),
  };
}

export interface SQLiteExternalCacheStoreOptions {
  /** Shared `DatabaseSync` instance (e.g. from `SQLiteStorage.getRawDatabase()`). */
  db?: any;
  /** Standalone SQLite database file path (used when `db` is not supplied). */
  dbPath?: string;
  /** Whether `close()` should close the underlying database handle. */
  ownsConnection?: boolean;
  /** Optional FTS5 tokenizer (`"unicode61"` default, or `"trigram"`). */
  tokenizer?: SQLiteFtsTokenizer;
}

/**
 * Production SQLite storage engine for the unified public external knowledge cache pool.
 *
 * Uses physically isolated tables (`ai_ext_cache_entries` + External Content FTS5
 * `ai_ext_cache_fts` with automatic sync triggers), keeping web/tool caches completely
 * separate from `ai_kb_*`, `ai_tag_kb_*`, and `ai_memories_*`.
 */
export class SQLiteExternalCacheStore implements IExternalCacheStore {
  public readonly dbPath?: string;
  private readonly db: any;
  private readonly ownsConnection: boolean;
  private readonly stmtCache: StatementCache;
  private readonly tokenizerOption?: SQLiteFtsTokenizer;
  private ftsTokenizer: SQLiteFtsTokenizer = "unicode61";
  private hasFTS5 = false;
  private initialized = false;
  private closed = false;

  constructor(options: SQLiteExternalCacheStoreOptions = {}) {
    this.tokenizerOption = options.tokenizer;
    if (options.db) {
      this.db = options.db;
      this.ownsConnection = options.ownsConnection ?? false;
    } else {
      this.dbPath = options.dbPath ?? "./data/ai-session.db";
      this.ownsConnection = options.ownsConnection ?? true;
      this.db = openSQLiteDatabase(
        this.dbPath,
        `Failed to initialize SQLite external cache database at ${this.dbPath}`
      );
    }

    this.stmtCache = new StatementCache(this.db, MAX_CACHED_STATEMENTS);
    this.init();
  }

  init(): void {
    if (this.initialized) return;
    this.ftsTokenizer = normalizeFtsTokenizer(this.tokenizerOption);
    applySQLitePragmas(this.db, this.ownsConnection);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_ext_cache_entries (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_name TEXT NOT NULL,
        cache_key TEXT UNIQUE,
        normalized_query TEXT NOT NULL,
        topic TEXT,
        subject TEXT,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL,
        facts_json TEXT NOT NULL DEFAULT '[]',
        raw_result TEXT,
        sources_json TEXT NOT NULL DEFAULT '[]',
        search_text TEXT NOT NULL,
        index_for_rag INTEGER NOT NULL DEFAULT 1,
        volatility TEXT NOT NULL,
        published_at INTEGER,
        fetched_at INTEGER NOT NULL,
        soft_expires_at INTEGER NOT NULL,
        hard_expires_at INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_ext_cache_kind_query
        ON ai_ext_cache_entries(source_kind, normalized_query);
      CREATE INDEX IF NOT EXISTS idx_ai_ext_cache_kind_topic
        ON ai_ext_cache_entries(source_kind, topic);
      CREATE INDEX IF NOT EXISTS idx_ai_ext_cache_hard_exp
        ON ai_ext_cache_entries(hard_expires_at);
      CREATE INDEX IF NOT EXISTS idx_ai_ext_cache_last_access
        ON ai_ext_cache_entries(last_accessed_at);
    `);

    // Backfill `subject` column on pre-v2 databases seamlessly
    try {
      const cols = this.db
        .prepare("PRAGMA table_info(ai_ext_cache_entries)")
        .all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "subject")) {
        this.db.exec("ALTER TABLE ai_ext_cache_entries ADD COLUMN subject TEXT;");
      }
    } catch {
      // Ignore if restricted
    }

    let needsFtsRebuild = false;
    try {
      const existingFts = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_ext_cache_fts'")
        .get() as { sql?: string } | undefined;
      if (existingFts?.sql) {
        const match = /tokenize\s*=\s*['"]?([a-z0-9_]+)['"]?/i.exec(existingFts.sql);
        const existingTokenizer = match?.[1]?.toLowerCase() ?? "unicode61";
        if (existingTokenizer !== this.ftsTokenizer) {
          this.db.exec(`
            DROP TRIGGER IF EXISTS ai_ext_cache_ai;
            DROP TRIGGER IF EXISTS ai_ext_cache_ad;
            DROP TRIGGER IF EXISTS ai_ext_cache_au;
            DROP TABLE IF EXISTS ai_ext_cache_fts;
          `);
          needsFtsRebuild = true;
        }
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_ext_cache_fts USING fts5(
          topic,
          normalized_query,
          search_text,
          content='ai_ext_cache_entries',
          content_rowid='rowid',
          tokenize='${this.ftsTokenizer}'
        );
        CREATE TRIGGER IF NOT EXISTS ai_ext_cache_ai AFTER INSERT ON ai_ext_cache_entries BEGIN
          INSERT INTO ai_ext_cache_fts(rowid, topic, normalized_query, search_text)
          VALUES (new.rowid, COALESCE(new.topic, ''), new.normalized_query, new.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS ai_ext_cache_ad AFTER DELETE ON ai_ext_cache_entries BEGIN
          INSERT INTO ai_ext_cache_fts(ai_ext_cache_fts, rowid, topic, normalized_query, search_text)
          VALUES ('delete', old.rowid, COALESCE(old.topic, ''), old.normalized_query, old.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS ai_ext_cache_au AFTER UPDATE ON ai_ext_cache_entries BEGIN
          INSERT INTO ai_ext_cache_fts(ai_ext_cache_fts, rowid, topic, normalized_query, search_text)
          VALUES ('delete', old.rowid, COALESCE(old.topic, ''), old.normalized_query, old.search_text);
          INSERT INTO ai_ext_cache_fts(rowid, topic, normalized_query, search_text)
          VALUES (new.rowid, COALESCE(new.topic, ''), new.normalized_query, new.search_text);
        END;
      `);
      this.hasFTS5 = true;
      if (needsFtsRebuild) {
        this.rebuildFTS();
      }
    } catch {
      this.hasFTS5 = false;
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
         VALUES ('external_cache_storage', ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           version = MAX(ai_schema_migrations.version, excluded.version),
           applied_at = excluded.applied_at`
      )
      .run(EXTERNAL_CACHE_SCHEMA_VERSION, Date.now());

    this.initialized = true;
  }

  rebuildFTS(): void {
    if (!this.hasFTS5) return;
    runInTransaction(this.db, () => {
      this.db.exec("INSERT INTO ai_ext_cache_fts(ai_ext_cache_fts) VALUES('rebuild');");
    });
  }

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

  private findMergeTarget(
    input: ExternalCacheWriteInput,
    normQuery: string,
    inputSources: ExternalCacheSourceRef[]
  ): ExternalCacheEntry | undefined {
    if (input.cacheKey) {
      const row = this.stmtCache
        .get(`SELECT * FROM ai_ext_cache_entries WHERE cache_key = ? LIMIT 1`)
        .get(input.cacheKey) as ExternalCacheRow | undefined;
      return row ? mapRow(row) : undefined;
    }

    const byQuery = this.stmtCache
      .get(
        `SELECT * FROM ai_ext_cache_entries
         WHERE source_kind = ? AND cache_key IS NULL AND normalized_query = ?
         ORDER BY fetched_at DESC LIMIT 5`
      )
      .all(input.sourceKind, normQuery) as ExternalCacheRow[];
    for (const row of byQuery) {
      const candidate = mapRow(row);
      if (areEntriesCompatibleForMerge(candidate, { ...input, normalizedQuery: normQuery, aliases: input.aliases ?? [] })) {
        return candidate;
      }
    }

    const normTopic = input.topic ? normalizeCacheQuery(input.topic) : "";
    if (normTopic) {
      const topicCandidates = this.stmtCache
        .get(
          `SELECT * FROM ai_ext_cache_entries
           WHERE source_kind = ? AND cache_key IS NULL AND topic IS NOT NULL
           ORDER BY fetched_at DESC LIMIT 100`
        )
        .all(input.sourceKind) as ExternalCacheRow[];
      for (const row of topicCandidates) {
        if (row.topic && normalizeCacheQuery(row.topic) === normTopic) {
          const candidate = mapRow(row);
          if (areEntriesCompatibleForMerge(candidate, { ...input, normalizedQuery: normQuery, aliases: input.aliases ?? [] })) {
            return candidate;
          }
        }
      }
    }

    if (inputSources.length > 0) {
      const recentRows = this.stmtCache
        .get(
          `SELECT * FROM ai_ext_cache_entries
           WHERE source_kind = ? AND cache_key IS NULL AND sources_json != '[]'
           ORDER BY fetched_at DESC LIMIT 200`
        )
        .all(input.sourceKind) as ExternalCacheRow[];
      let best: ExternalCacheEntry | undefined;
      let bestOverlap = 0;
      for (const row of recentRows) {
        const candidate = mapRow(row);
        const overlap = computeUrlOverlap(candidate.sources, inputSources);
        if (
          overlap >= DEFAULT_EXTERNAL_CACHE_DEFAULTS.urlOverlapMergeThreshold &&
          overlap > bestOverlap &&
          areEntriesCompatibleForMerge(candidate, { ...input, normalizedQuery: normQuery, aliases: input.aliases ?? [] })
        ) {
          best = candidate;
          bestOverlap = overlap;
        }
      }
      if (best) return best;
    }

    return undefined;
  }

  upsert(input: ExternalCacheWriteInput): ExternalCacheEntry {
    const fetchedAt = input.fetchedAt ?? Date.now();
    const normQuery = normalizeCacheQuery(input.normalizedQuery) || input.sourceName;
    const sources = dedupeSources(input.sources);
    const facts = (input.facts ?? [])
      .map((f) => f.trim())
      .filter(Boolean)
      .slice(0, DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxFacts);

    return runInTransaction(this.db, () => {
      const existing = this.findMergeTarget(input, normQuery, sources);

      if (existing) {
        const mergedAliases = mergeAliases(
          existing.aliases,
          [existing.normalizedQuery, ...(input.aliases ?? [])],
          normQuery
        );
        const nextSources = sources.length > 0 ? sources : existing.sources;
        const nextTopic = input.topic ?? existing.topic;
        const nextSubject = input.subject ?? existing.subject;
        const searchText = buildExternalCacheSearchText({
          topic: nextTopic,
          subject: nextSubject,
          normalizedQuery: normQuery,
          aliases: mergedAliases,
          summary: input.summary,
          facts,
          sources: nextSources,
        });
        const indexForRag = input.indexForRag ?? existing.indexForRag;
        const publishedAt = input.publishedAt ?? existing.publishedAt;

        this.stmtCache
          .get(
            `UPDATE ai_ext_cache_entries
             SET source_name = ?,
                 cache_key = ?,
                 normalized_query = ?,
                 topic = ?,
                 subject = ?,
                 aliases_json = ?,
                 summary = ?,
                 facts_json = ?,
                 raw_result = ?,
                 sources_json = ?,
                 search_text = ?,
                 index_for_rag = ?,
                 volatility = ?,
                 published_at = ?,
                 fetched_at = ?,
                 soft_expires_at = ?,
                 hard_expires_at = ?,
                 content_hash = ?,
                 last_accessed_at = ?
             WHERE id = ?`
          )
          .run(
            input.sourceName,
            input.cacheKey ?? null,
            normQuery,
            nextTopic ?? null,
            nextSubject ?? null,
            JSON.stringify(mergedAliases),
            input.summary,
            JSON.stringify(facts),
            input.rawResult ?? null,
            JSON.stringify(nextSources),
            searchText,
            indexForRag ? 1 : 0,
            input.volatility,
            publishedAt ?? null,
            fetchedAt,
            input.softExpiresAt,
            input.hardExpiresAt,
            input.contentHash,
            fetchedAt,
            existing.id
          );

        return {
          ...existing,
          sourceName: input.sourceName,
          cacheKey: input.cacheKey,
          normalizedQuery: normQuery,
          topic: nextTopic,
          subject: nextSubject,
          aliases: mergedAliases,
          summary: input.summary,
          facts,
          rawResult: input.rawResult,
          sources: nextSources,
          indexForRag,
          volatility: input.volatility,
          publishedAt,
          fetchedAt,
          softExpiresAt: input.softExpiresAt,
          hardExpiresAt: input.hardExpiresAt,
          contentHash: input.contentHash,
          lastAccessedAt: fetchedAt,
        };
      }

      const id = generateExternalCacheId();
      const aliases = mergeAliases([], input.aliases ?? [], normQuery);
      const indexForRag = input.indexForRag ?? true;
      const searchText = buildExternalCacheSearchText({
        topic: input.topic,
        subject: input.subject,
        normalizedQuery: normQuery,
        aliases,
        summary: input.summary,
        facts,
        sources,
      });

      this.stmtCache
        .get(
          `INSERT INTO ai_ext_cache_entries (
            id, source_kind, source_name, cache_key, normalized_query, topic, subject,
            aliases_json, summary, facts_json, raw_result, sources_json, search_text,
            index_for_rag, volatility, published_at, fetched_at, soft_expires_at,
            hard_expires_at, content_hash, hit_count, last_accessed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
        )
        .run(
          id,
          input.sourceKind,
          input.sourceName,
          input.cacheKey ?? null,
          normQuery,
          input.topic ?? null,
          input.subject ?? null,
          JSON.stringify(aliases),
          input.summary,
          JSON.stringify(facts),
          input.rawResult ?? null,
          JSON.stringify(sources),
          searchText,
          indexForRag ? 1 : 0,
          input.volatility,
          input.publishedAt ?? null,
          fetchedAt,
          input.softExpiresAt,
          input.hardExpiresAt,
          input.contentHash,
          fetchedAt
        );

      return {
        id,
        sourceKind: input.sourceKind,
        sourceName: input.sourceName,
        cacheKey: input.cacheKey,
        normalizedQuery: normQuery,
        topic: input.topic,
        subject: input.subject,
        aliases,
        summary: input.summary,
        facts,
        rawResult: input.rawResult,
        sources,
        indexForRag,
        volatility: input.volatility,
        publishedAt: input.publishedAt,
        fetchedAt,
        softExpiresAt: input.softExpiresAt,
        hardExpiresAt: input.hardExpiresAt,
        contentHash: input.contentHash,
        hitCount: 0,
        lastAccessedAt: fetchedAt,
      };
    });
  }

  private touchEntries(ids: string[], now: number): void {
    if (ids.length === 0) return;
    const stmt = this.stmtCache.get(
      `UPDATE ai_ext_cache_entries SET hit_count = hit_count + 1, last_accessed_at = ? WHERE id = ?`
    );
    for (const id of ids) {
      stmt.run(now, id);
    }
  }

  getByCacheKey(
    cacheKey: string,
    options?: { now?: number; includeExpired?: boolean; touch?: boolean }
  ): { entry: ExternalCacheEntry; freshness: ExternalCacheFreshness } | null {
    const row = this.stmtCache
      .get(`SELECT * FROM ai_ext_cache_entries WHERE cache_key = ? LIMIT 1`)
      .get(cacheKey) as ExternalCacheRow | undefined;
    if (!row) return null;

    const entry = mapRow(row);
    const now = options?.now ?? Date.now();
    const freshness = getExternalCacheFreshness(entry, now);
    if (freshness === "expired" && !options?.includeExpired) {
      return null;
    }

    if (options?.touch !== false) {
      this.touchEntries([entry.id], now);
      entry.hitCount += 1;
      entry.lastAccessedAt = now;
    }
    return { entry, freshness };
  }

  search(options: {
    query: string;
    limit: number;
    now?: number;
    includeStale?: boolean;
    sourceKinds?: ExternalCacheSourceKind[];
    ragOnly?: boolean;
  }): ScoredExternalCacheEntry[] {
    const now = options.now ?? Date.now();
    const includeStale = options.includeStale ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.includeStaleInRag;
    const ragOnly = options.ragOnly ?? true;
    const limit = Math.max(1, options.limit);
    const expiryCol = includeStale ? "hard_expires_at" : "soft_expires_at";

    const extraClauses: string[] = [`e.${expiryCol} > ?`];
    const extraParams: Array<string | number> = [now];
    if (ragOnly) {
      extraClauses.push("e.index_for_rag = 1");
    }
    if (options.sourceKinds && options.sourceKinds.length > 0) {
      const placeholders = options.sourceKinds.map(() => "?").join(", ");
      extraClauses.push(`e.source_kind IN (${placeholders})`);
      extraParams.push(...options.sourceKinds);
    }
    const whereSql = extraClauses.join(" AND ");

    const results: ScoredExternalCacheEntry[] = [];
    const seenIds = new Set<string>();

    if (this.hasFTS5) {
      const matchQuery = buildExternalCacheFtsMatchQuery(options.query, this.ftsTokenizer);
      if (matchQuery) {
        try {
          const rows = this.db
            .prepare(
              `SELECT e.*, bm25(ai_ext_cache_fts, 4.0, 3.0, 1.0) AS rank
               FROM ai_ext_cache_fts
               JOIN ai_ext_cache_entries e ON e.rowid = ai_ext_cache_fts.rowid
               WHERE ai_ext_cache_fts MATCH ? AND ${whereSql}
               ORDER BY rank ASC
               LIMIT ?`
            )
            .all(matchQuery, ...extraParams, limit * 5) as ExternalCacheRow[];

          for (const row of rows) {
            const entry = mapRow(row);
            const freshness = getExternalCacheFreshness(entry, now);
            if (freshness === "expired" || (freshness === "stale" && !includeStale)) continue;
            const rel = computeExternalCacheRelevance(entry, options.query);
            if (rel.score <= 0) continue;
            // Unified [0, 1] scale across FTS5 and lexical fallback prevents rank-scale inversion
            const freshnessFactor = freshness === "fresh" ? 1.0 : 0.8;
            seenIds.add(entry.id);
            results.push({
              entry,
              freshness,
              score: rel.score * freshnessFactor,
              matchedBy: rel.exactHit ? ["exact", "fts"] : ["fts"],
            });
          }
        } catch {
          // Fall back to lexical scan below
        }
      }
    }

    if (results.length < limit * 2) {
      const candidates = this.db
        .prepare(
          `SELECT e.* FROM ai_ext_cache_entries e
           WHERE ${whereSql}
           ORDER BY e.fetched_at DESC
           LIMIT 300`
        )
        .all(...extraParams) as ExternalCacheRow[];

      for (const row of candidates) {
        if (seenIds.has(row.id)) continue;
        const entry = mapRow(row);
        const freshness = getExternalCacheFreshness(entry, now);
        if (freshness === "expired" || (freshness === "stale" && !includeStale)) continue;
        const rel = computeExternalCacheRelevance(entry, options.query);
        if (rel.score <= 0) continue;
        const freshnessFactor = freshness === "fresh" ? 1.0 : 0.8;
        results.push({
          entry,
          freshness,
          score: rel.score * freshnessFactor,
          matchedBy: rel.exactHit ? ["exact", "keyword"] : ["keyword"],
        });
      }
    }

    results.sort((a, b) => b.score - a.score || b.entry.fetchedAt - a.entry.fetchedAt);
    const top = results.slice(0, limit);
    if (top.length > 0) {
      this.touchEntries(
        top.map((t) => t.entry.id),
        now
      );
      for (const item of top) {
        item.entry.hitCount += 1;
        item.entry.lastAccessedAt = now;
      }
    }
    return top;
  }

  getById(id: string): ExternalCacheEntry | null {
    const row = this.stmtCache
      .get(`SELECT * FROM ai_ext_cache_entries WHERE id = ? LIMIT 1`)
      .get(id) as ExternalCacheRow | undefined;
    return row ? mapRow(row) : null;
  }

  delete(id: string): boolean {
    const res = this.stmtCache.get(`DELETE FROM ai_ext_cache_entries WHERE id = ?`).run(id);
    return Number(res?.changes ?? 0) > 0;
  }

  clear(): number {
    const res = this.stmtCache.get(`DELETE FROM ai_ext_cache_entries`).run();
    return Number(res?.changes ?? 0);
  }

  prune(options?: { now?: number; maxEntries?: number }): number {
    const now = options?.now ?? Date.now();
    return runInTransaction(this.db, () => {
      const expRes = this.stmtCache
        .get(`DELETE FROM ai_ext_cache_entries WHERE hard_expires_at <= ?`)
        .run(now);
      let removed = Number(expRes?.changes ?? 0);

      const maxEntries = options?.maxEntries;
      if (maxEntries !== undefined && maxEntries >= 0) {
        const countRow = this.stmtCache
          .get(`SELECT COUNT(*) AS cnt FROM ai_ext_cache_entries`)
          .get() as { cnt: number };
        const excess = Number(countRow?.cnt ?? 0) - maxEntries;
        if (excess > 0) {
          const trimRes = this.stmtCache
            .get(
              `DELETE FROM ai_ext_cache_entries
               WHERE id IN (
                 SELECT id FROM ai_ext_cache_entries
                 ORDER BY last_accessed_at ASC, fetched_at ASC
                 LIMIT ?
               )`
            )
            .run(excess);
          removed += Number(trimRes?.changes ?? 0);
        }
      }
      return removed;
    });
  }

  getStats(now: number = Date.now()): ExternalCacheStats {
    const row = this.stmtCache
      .get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN soft_expires_at > ? THEN 1 ELSE 0 END) AS fresh,
           SUM(CASE WHEN soft_expires_at <= ? AND hard_expires_at > ? THEN 1 ELSE 0 END) AS stale,
           SUM(CASE WHEN hard_expires_at <= ? THEN 1 ELSE 0 END) AS expired,
           SUM(CASE WHEN source_kind = 'web_search' THEN 1 ELSE 0 END) AS web_cnt,
           SUM(CASE WHEN source_kind = 'tool' THEN 1 ELSE 0 END) AS tool_cnt,
           SUM(CASE WHEN source_kind = 'mcp' THEN 1 ELSE 0 END) AS mcp_cnt
         FROM ai_ext_cache_entries`
      )
      .get(now, now, now, now) as {
      total: number;
      fresh: number | null;
      stale: number | null;
      expired: number | null;
      web_cnt: number | null;
      tool_cnt: number | null;
      mcp_cnt: number | null;
    };

    return {
      entries: Number(row?.total ?? 0),
      fresh: Number(row?.fresh ?? 0),
      stale: Number(row?.stale ?? 0),
      expired: Number(row?.expired ?? 0),
      webSearchEntries: Number(row?.web_cnt ?? 0),
      toolEntries: Number(row?.tool_cnt ?? 0),
      mcpEntries: Number(row?.mcp_cnt ?? 0),
      hasFTS5: this.hasFTS5,
    };
  }
}
