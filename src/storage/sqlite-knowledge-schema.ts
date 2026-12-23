import { extractKnowledgeQueryTerms } from "../knowledge/query-utils.js";
import type { KnowledgeStats, ScopedTagRef } from "../types/knowledge.js";
import { applySQLitePragmas, normalizeFtsTokenizer, type SQLiteFtsTokenizer } from "./sqlite-utils.js";

export const KNOWLEDGE_SCHEMA_VERSION = 2;

export interface KnowledgeStoreContext {
  readonly db: any;
  readonly getStatement: (sql: string) => any;
  readonly runInTransaction: <T>(fn: () => T) => T;
  readonly hasKbFTS5: boolean;
  readonly hasTagFTS5: boolean;
  readonly ftsTokenizer: SQLiteFtsTokenizer;
}

export interface KbSourceRow {
  kb_id: string;
  title: string | null;
  description: string | null;
  mode: string;
  source_path: string | null;
  updated_at: number;
  doc_count: number;
  chunk_count: number;
}

export interface KbDocumentRow {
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

export interface KbChunkRow {
  id: number;
  kb_id: string;
  doc_id: string;
  heading: string;
  content: string;
  tokens: number;
}

export interface KbFtsChunkRow extends KbChunkRow {
  rank: number;
}

export interface KbOutlineRow {
  kb_id: string;
  doc_id: string;
  heading: string;
}

export interface TagSourceRow {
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

export interface TagDocumentRow {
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

export interface TagChunkRow {
  id: number;
  scope: string;
  doc_id: string;
  heading: string;
  content: string;
  tokens: number;
  matched_tag: string;
  rank?: number;
}

export interface TagOutlineRow {
  scope: string;
  doc_id: string;
  heading: string;
  matched_tag: string;
}

export function buildFtsMatchQuery(
  rawQuery: string,
  tokenizer: SQLiteFtsTokenizer = "unicode61"
): string | null {
  const cleaned = rawQuery.replace(/["'^*()\-:+{}[\]]/g, " ").trim();
  if (!cleaned) return null;

  if (tokenizer === "trigram") {
    const rawParts = cleaned
      .split(/[\s,，.。!！?？;；:：、/\\]+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length >= 3);
    const termSet = new Set<string>(rawParts);
    for (const t of extractKnowledgeQueryTerms(cleaned)) {
      if (t.length >= 3) termSet.add(t);
      if (termSet.size >= 20) break;
    }
    const words = Array.from(termSet).slice(0, 20);
    if (words.length === 0) return null;
    return words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" OR ");
  }

  const rawWords = cleaned
    .split(/[\s,，.。!！?？;；:：、/\\]+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length >= 2 && !/^(and|or|not|near)$/i.test(w));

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

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export function safeParseJsonObject(
  raw: string | null | undefined
): Record<string, unknown> | undefined {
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

export function buildTagPredicate(
  tags: ScopedTagRef[],
  alias: string
): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const ref of tags) {
    clauses.push(`(${alias}.scope = ? AND ${alias}.tag = ?)`);
    params.push(ref.scope, ref.tag);
  }
  return { sql: `(${clauses.join(" OR ")})`, params };
}

export function initKnowledgeSchema(
  db: any,
  ownsConnection: boolean,
  tokenizer?: SQLiteFtsTokenizer
): { hasKbFTS5: boolean; hasTagFTS5: boolean; ftsTokenizer: SQLiteFtsTokenizer } {
  const ftsTokenizer = normalizeFtsTokenizer(tokenizer);
  applySQLitePragmas(db, ownsConnection);

  // -----------------------------------------------------------------------
  // Pool 1: Application-level named knowledge bases (`ai_kb_*`)
  // -----------------------------------------------------------------------
  db.exec(`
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
      PRIMARY KEY (kb_id, doc_id),
      FOREIGN KEY (kb_id) REFERENCES ai_kb_sources(kb_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ai_kb_docs_kb ON ai_kb_docs(kb_id);

    CREATE TABLE IF NOT EXISTS ai_kb_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kb_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (kb_id, doc_id) REFERENCES ai_kb_docs(kb_id, doc_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ai_kb_chunks_kb_doc ON ai_kb_chunks(kb_id, doc_id);
  `);

  let hasKbFTS5 = false;
  try {
    // External content FTS5 avoids duplicating heading/content text on disk;
    // triggers keep it automatically consistent including ON DELETE CASCADE.
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ai_kb_fts USING fts5(
        heading,
        content,
        content='ai_kb_chunks',
        content_rowid='id',
        tokenize='${ftsTokenizer}'
      );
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
    `);
    hasKbFTS5 = true;
  } catch {
    hasKbFTS5 = false;
  }

  // -----------------------------------------------------------------------
  // Pool 2: Multi-tenant scoped-tag knowledge bases (`ai_tag_kb_*`)
  // -----------------------------------------------------------------------
  db.exec(`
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
      PRIMARY KEY (scope, tag, doc_id),
      FOREIGN KEY (scope, tag) REFERENCES ai_tag_kb_sources(scope, tag) ON DELETE CASCADE,
      FOREIGN KEY (scope, doc_id) REFERENCES ai_tag_kb_docs(scope, doc_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_doc_tags_doc ON ai_tag_kb_doc_tags(scope, doc_id);

    CREATE TABLE IF NOT EXISTS ai_tag_kb_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (scope, doc_id) REFERENCES ai_tag_kb_docs(scope, doc_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_chunks_scope_doc ON ai_tag_kb_chunks(scope, doc_id);

    CREATE TABLE IF NOT EXISTS ai_tag_kb_chunk_tags (
      scope TEXT NOT NULL,
      tag TEXT NOT NULL,
      chunk_id INTEGER NOT NULL,
      PRIMARY KEY (scope, tag, chunk_id),
      FOREIGN KEY (scope, tag) REFERENCES ai_tag_kb_sources(scope, tag) ON DELETE CASCADE,
      FOREIGN KEY (chunk_id) REFERENCES ai_tag_kb_chunks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ai_tag_kb_chunk_tags_chunk ON ai_tag_kb_chunk_tags(chunk_id);
  `);

  let hasTagFTS5 = false;
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ai_tag_kb_fts USING fts5(
        heading,
        content,
        content='ai_tag_kb_chunks',
        content_rowid='id',
        tokenize='${ftsTokenizer}'
      );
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
    `);
    hasTagFTS5 = true;
  } catch {
    hasTagFTS5 = false;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_schema_migrations (
      component TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO ai_schema_migrations (component, version, applied_at)
     VALUES ('knowledge_storage', ?, ?)
     ON CONFLICT(component) DO UPDATE SET
       version = MAX(ai_schema_migrations.version, excluded.version),
       applied_at = excluded.applied_at`
  ).run(KNOWLEDGE_SCHEMA_VERSION, Date.now());

  return { hasKbFTS5, hasTagFTS5, ftsTokenizer };
}

export function getKnowledgeStats(ctx: KnowledgeStoreContext): KnowledgeStats {
  const kbSources = Number(
    (ctx.getStatement(`SELECT COUNT(*) AS cnt FROM ai_kb_sources`).get() as { cnt: number })?.cnt ?? 0
  );
  const kbDocs = Number(
    (ctx.getStatement(`SELECT COUNT(*) AS cnt FROM ai_kb_docs`).get() as { cnt: number })?.cnt ?? 0
  );
  const kbChunks = Number(
    (ctx.getStatement(`SELECT COUNT(*) AS cnt FROM ai_kb_chunks`).get() as { cnt: number })?.cnt ?? 0
  );
  const tagSources = Number(
    (ctx.getStatement(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_sources`).get() as { cnt: number })?.cnt ?? 0
  );
  const tagDocs = Number(
    (ctx.getStatement(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_docs`).get() as { cnt: number })?.cnt ?? 0
  );
  const tagChunks = Number(
    (ctx.getStatement(`SELECT COUNT(*) AS cnt FROM ai_tag_kb_chunks`).get() as { cnt: number })?.cnt ?? 0
  );

  return {
    kb: { sources: kbSources, docs: kbDocs, chunks: kbChunks, hasFTS5: ctx.hasKbFTS5 },
    tag: {
      sources: tagSources,
      docs: tagDocs,
      chunks: tagChunks,
      tags: tagSources,
      hasFTS5: ctx.hasTagFTS5,
    },
  };
}
