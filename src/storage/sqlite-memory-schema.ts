import { extractQueryKeywords } from "../memory/tag-utils.js";
import type {
  KeywordDocFrequencyResult,
  MemoryKind,
  MemoryRecord,
  MemoryStatus,
} from "../types/memory.js";
import { applySQLitePragmas, normalizeFtsTokenizer, type SQLiteFtsTokenizer } from "./sqlite-utils.js";

export const MEMORY_SCHEMA_VERSION = 3;
export const MAX_IDF_CACHE_ENTRIES = 2048;
export const MAX_IDF_KEYWORDS_PER_ENTRY = 1024;

export interface RawMemoryRow {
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

export interface MemoryStoreContext {
  readonly db: any;
  readonly getStatement: (sql: string) => any;
  readonly hasFTS5: boolean;
  readonly ftsTokenizer: SQLiteFtsTokenizer;
  readonly idfCache: IdfLruCache;
}

/**
 * Bounded LRU cache for per-(scope, sortedTags) keyword document frequencies.
 */
export class IdfLruCache {
  private readonly entries = new Map<string, KeywordDocFrequencyResult>();

  constructor(
    private readonly maxEntries: number = MAX_IDF_CACHE_ENTRIES,
    private readonly maxKeywordsPerEntry: number = MAX_IDF_KEYWORDS_PER_ENTRY
  ) {}

  get(key: string): KeywordDocFrequencyResult | undefined {
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      // Refresh LRU position
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, entry: KeywordDocFrequencyResult): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, entry);
  }

  setKeywordFrequency(entry: KeywordDocFrequencyResult, keyword: string, value: number): void {
    const map = entry.frequencies;
    if (map.size >= this.maxKeywordsPerEntry && !map.has(keyword)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) {
        map.delete(oldest);
      }
    }
    map.set(keyword, value);
  }

  clear(): void {
    if (this.entries.size > 0) {
      this.entries.clear();
    }
  }
}

export function sanitizeFtsQueryTokens(query: string): string[] {
  const cleaned = query.replace(/["'^*()\-:+{}[\]]/g, " ").trim();
  if (!cleaned) return [];

  const tokens = extractQueryKeywords(cleaned, { minLength: 2, maxLength: 32, maxCount: 24 });
  const set = new Set<string>(tokens);
  const rawWords = cleaned.split(/[\s,，.。!！?？;；:：、/\\]+/);
  for (let i = 0; i < rawWords.length; i++) {
    const w = rawWords[i].trim().toLowerCase();
    if (w.length >= 2) set.add(w);
  }
  const result: string[] = [];
  for (const w of set) {
    if (!/^(and|or|not|near)$/i.test(w)) {
      result.push(w);
      if (result.length >= 20) break;
    }
  }
  return result;
}

export function buildFtsKeywordsText(summary: string, keywords: string[]): string {
  const extra = extractQueryKeywords(summary, { minLength: 2, maxLength: 32, maxCount: 40 });
  const set = new Set<string>([...keywords, ...extra]);
  return Array.from(set).join(" ");
}

export function deleteMemoryFtsById(
  ctx: Pick<MemoryStoreContext, "getStatement" | "hasFTS5">,
  id: string
): void {
  if (!ctx.hasFTS5) return;
  try {
    ctx.getStatement(
      "DELETE FROM ai_memories_fts WHERE rowid = (SELECT rowid FROM ai_memories WHERE id = ?)"
    ).run(id);
  } catch {
    // gracefully ignore FTS delete failures
  }
}

export function syncMemoryFtsRow(
  ctx: Pick<MemoryStoreContext, "getStatement" | "hasFTS5">,
  id: string,
  scope: string,
  summary: string,
  keywords: string[],
  status: MemoryStatus
): void {
  if (!ctx.hasFTS5) return;
  try {
    const row = ctx.getStatement("SELECT rowid AS rid FROM ai_memories WHERE id = ?").get(id) as
      | { rid: number }
      | undefined;
    if (!row) return;
    ctx.getStatement("DELETE FROM ai_memories_fts WHERE rowid = ?").run(row.rid);
    if (status === "active") {
      const keywordsText = buildFtsKeywordsText(summary, keywords);
      ctx.getStatement(
        "INSERT INTO ai_memories_fts (rowid, summary, keywords_text, memory_id, scope) VALUES (?, ?, ?, ?, ?)"
      ).run(row.rid, summary, keywordsText, id, scope);
    }
  } catch {
    // gracefully ignore FTS sync failures
  }
}

export function rebuildMemoryFts(
  ctx: Pick<MemoryStoreContext, "db" | "getStatement" | "hasFTS5">,
  runInTransaction: <T>(fn: () => T) => T
): void {
  if (!ctx.hasFTS5) return;

  runInTransaction(() => {
    ctx.db.exec("DELETE FROM ai_memories_fts;");
    const rows = ctx.db
      .prepare("SELECT rowid AS rid, id, scope, summary, keywords_json FROM ai_memories WHERE status = 'active'")
      .all() as Array<{ rid: number; id: string; scope: string; summary: string; keywords_json: string }>;

    const insertFts = ctx.getStatement(
      "INSERT INTO ai_memories_fts (rowid, summary, keywords_text, memory_id, scope) VALUES (?, ?, ?, ?, ?)"
    );

    for (const r of rows) {
      let keywords: string[] = [];
      try {
        const parsed = JSON.parse(r.keywords_json);
        if (Array.isArray(parsed)) keywords = parsed;
      } catch {
        keywords = [];
      }
      insertFts.run(r.rid, r.summary, buildFtsKeywordsText(r.summary, keywords), r.id, r.scope);
    }
  });
}

export function getTagsForMemory(
  getStatement: (sql: string) => any,
  memoryId: string
): string[] {
  const stmt = getStatement("SELECT tag FROM ai_memory_tags WHERE memory_id = ? ORDER BY tag ASC");
  const rows = stmt.all(memoryId) as Array<{ tag: string }>;
  return rows.map((r) => r.tag);
}

export function hydrateMemoryRow(
  getStatement: (sql: string) => any,
  row: RawMemoryRow,
  preloadedTags?: string[]
): MemoryRecord {
  let keywords: string[] = [];
  let metadata: Record<string, unknown> | undefined;
  if (row.keywords_json && row.keywords_json !== "[]") {
    try {
      const parsed = JSON.parse(row.keywords_json);
      if (Array.isArray(parsed)) keywords = parsed;
    } catch {
      keywords = [];
    }
  }
  if (row.metadata_json && row.metadata_json !== "{}") {
    try {
      const parsed = JSON.parse(row.metadata_json);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
        metadata = parsed;
      }
    } catch {
      metadata = undefined;
    }
  }

  return {
    id: row.id,
    scope: row.scope,
    tags: preloadedTags ?? getTagsForMemory(getStatement, row.id),
    summary: row.summary,
    kind: row.kind as MemoryKind,
    importance: row.importance,
    pinned: row.pinned === 1,
    status: row.status as MemoryStatus,
    supersedesId: row.supersedes_id ?? undefined,
    contentHash: row.content_hash,
    tokens: row.tokens,
    sourceUserId: row.source_user_id ?? undefined,
    sourceSessionId: row.source_session_id ?? undefined,
    sourceMsgId: row.source_msg_id ?? undefined,
    keywords,
    metadata,
    hitCount: row.hit_count,
    lastAccessedAt: row.last_accessed_at ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function initMemorySchema(
  db: any,
  ownsConnection: boolean,
  tokenizer?: SQLiteFtsTokenizer
): { hasFTS5: boolean; ftsTokenizer: SQLiteFtsTokenizer } {
  const ftsTokenizer = normalizeFtsTokenizer(tokenizer);
  applySQLitePragmas(db, ownsConnection);

  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_memories (
      id                TEXT PRIMARY KEY,
      scope             TEXT NOT NULL,
      summary           TEXT NOT NULL,
      kind              TEXT NOT NULL DEFAULT 'fact',
      importance        REAL NOT NULL DEFAULT 0.5,
      pinned            INTEGER NOT NULL DEFAULT 0,
      status            TEXT NOT NULL DEFAULT 'active',
      supersedes_id     TEXT,
      content_hash      TEXT NOT NULL,
      tokens            INTEGER NOT NULL DEFAULT 0,
      source_user_id    TEXT,
      source_session_id TEXT,
      source_msg_id     TEXT,
      keywords_json     TEXT NOT NULL DEFAULT '[]',
      metadata_json     TEXT NOT NULL DEFAULT '{}',
      hit_count         INTEGER NOT NULL DEFAULT 0,
      last_accessed_at  INTEGER,
      expires_at        INTEGER,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_scope_status_time
      ON ai_memories(scope, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_scope_hash
      ON ai_memories(scope, content_hash);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_msg_unique
      ON ai_memories(scope, source_msg_id, content_hash)
      WHERE source_msg_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS ai_memory_tags (
      memory_id  TEXT NOT NULL,
      scope      TEXT NOT NULL,
      tag        TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (memory_id, scope, tag),
      FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_memory_tags_lookup
      ON ai_memory_tags(scope, tag, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_tags_mem
      ON ai_memory_tags(memory_id, scope, tag);

    CREATE TABLE IF NOT EXISTS ai_memory_keywords (
      memory_id TEXT NOT NULL,
      scope     TEXT NOT NULL,
      keyword   TEXT NOT NULL,
      weight    REAL NOT NULL DEFAULT 1.0,
      PRIMARY KEY (memory_id, scope, keyword),
      FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_memory_keywords_lookup
      ON ai_memory_keywords(scope, keyword, memory_id);

    CREATE TABLE IF NOT EXISTS ai_memory_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id  TEXT NOT NULL,
      scope      TEXT NOT NULL,
      action     TEXT NOT NULL,
      detail     TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_events_mid
      ON ai_memory_events(memory_id, created_at DESC);
  `);

  let hasFTS5 = false;
  let needsFtsRebuild = false;
  try {
    const existing = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_memories_fts'")
      .get() as { sql?: string } | undefined;
    if (existing?.sql) {
      const match = /tokenize\s*=\s*['"]?([a-z0-9_]+)['"]?/i.exec(existing.sql);
      const existingTokenizer = match?.[1]?.toLowerCase() ?? "unicode61";
      if (existingTokenizer !== ftsTokenizer) {
        db.exec("DROP TABLE IF EXISTS ai_memories_fts;");
        needsFtsRebuild = true;
      }
    }
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ai_memories_fts USING fts5(
        summary,
        keywords_text,
        memory_id UNINDEXED,
        scope UNINDEXED,
        tokenize='${ftsTokenizer}'
      );
    `);
    hasFTS5 = true;
    if (needsFtsRebuild) {
      const rows = db
        .prepare("SELECT rowid AS rid, id, scope, summary, keywords_json FROM ai_memories WHERE status = 'active'")
        .all() as Array<{ rid: number; id: string; scope: string; summary: string; keywords_json: string }>;
      if (rows.length > 0) {
        const insertFts = db.prepare(
          "INSERT INTO ai_memories_fts (rowid, summary, keywords_text, memory_id, scope) VALUES (?, ?, ?, ?, ?)"
        );
        for (const r of rows) {
          let keywords: string[] = [];
          try {
            const parsed = JSON.parse(r.keywords_json);
            if (Array.isArray(parsed)) keywords = parsed;
          } catch {
            keywords = [];
          }
          insertFts.run(r.rid, r.summary, buildFtsKeywordsText(r.summary, keywords), r.id, r.scope);
        }
      }
    }
  } catch {
    hasFTS5 = false;
  }

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_schema_migrations (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO ai_schema_migrations (component, version, applied_at)
       VALUES ('persistent_memory', ?, ?)
       ON CONFLICT(component) DO UPDATE SET
         version = CASE WHEN excluded.version > ai_schema_migrations.version THEN excluded.version ELSE ai_schema_migrations.version END,
         applied_at = CASE WHEN excluded.version > ai_schema_migrations.version THEN excluded.applied_at ELSE ai_schema_migrations.applied_at END`
    ).run(MEMORY_SCHEMA_VERSION, Date.now());
  } catch {
    // ignore if restricted
  }

  return { hasFTS5, ftsTokenizer };
}
