# TASK-016: SQLite 持久记忆存储引擎与纯内存存储实现

## 状态
- 状态：DONE
- 负责人：待定
- 依赖：TASK-015, TASK-021

## 目标
实现生产级 `SQLiteMemoryStorage`（默认复用 `SQLiteStorage` 共享 `DatabaseSync` 连接，也支持独立 `memoryDbPath`）以及零依赖 `InMemoryMemoryStorage`（单元测试、Node < 22.5 与 Cloudflare Workers 降级兜底）。

## 数据库 Schema（`PRAGMA user_version` 版本化迁移）
```sql
CREATE TABLE IF NOT EXISTS ai_memories (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL,              -- e.g. 'user:u1' | 'shared' | 'project:crm'
  summary           TEXT NOT NULL,
  kind              TEXT NOT NULL DEFAULT 'fact',
  importance        REAL NOT NULL DEFAULT 0.5,
  pinned            INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'active', -- active | superseded | archived | deleted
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

CREATE TABLE IF NOT EXISTS ai_memory_keywords (
  memory_id TEXT NOT NULL,
  scope     TEXT NOT NULL,
  keyword   TEXT NOT NULL,
  weight    REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (memory_id, scope, keyword),
  FOREIGN KEY (memory_id) REFERENCES ai_memories(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_memory_keywords_lookup
  ON ai_memory_keywords(scope, keyword);

-- FTS5 虚表（按探测结果启用；写入空格拼接关键词 + 摘要，使用 bm25() 排序）
CREATE VIRTUAL TABLE IF NOT EXISTS ai_memories_fts USING fts5(
  summary,
  keywords_text,
  memory_id UNINDEXED,
  scope UNINDEXED
);

CREATE TABLE IF NOT EXISTS ai_memory_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id  TEXT NOT NULL,
  scope      TEXT NOT NULL,
  action     TEXT NOT NULL, -- add | merge | supersede | prune | archive | delete | consolidate
  detail     TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_events_mid ON ai_memory_events(memory_id, created_at DESC);
```

## 关键工程要求
1. **复用 ADR-012 性能规范**：预编译语句缓存 `Map`、批量写/删使用 `BEGIN IMMEDIATE` 事务、启用 `PRAGMA foreign_keys = ON`。
2. **FTS5 兼容性探测与降级**：建表前探测 `fts5` 模块可用性；不可用时 `hasFTS5 = false`，`queryByFTS()` 平滑返回空数组，检索仍 100% 由 `ai_memory_keywords` 精确/前缀倒排驱动。
3. **关键词双索引解决中文 2 字词盲区**：`queryByKeywords()` 精确匹配 + 前缀匹配，严格按 `(scope, tag)` + `status = 'active'` + 可选 `lookbackDays` 过滤，支持 `matchMode: "any" | "all"`，候选数受 `maxCandidates` 截断，并按 `created_at DESC` 排序。
4. **FTS5 BM25 真实排序**：`queryByFTS()` **必须**使用 `ORDER BY bm25(ai_memories_fts)`（同时清洗 FTS5 保留符号 `AND/OR/NOT/-/*/"` 防止语法异常）。
5. **IDF 统计支持**：`getKeywordDocumentFrequencies(scope, tags, keywords)` 返回当前库内关键词出现文档数及总活跃记忆数，用于抑制泛词噪声。
6. **幂等、跨 Scope 物理隔离与软删**：`findBySourceMessage` 与部分唯一索引防止网络重试重复写入；若同一次写入涵盖多个不同 `scope`（如 `user:u1` + `project:crm`），必须**按 `scope` 各落一条独立记录**，绝不跨 `scope` 复用同一 `memory_id`，确保单用户删除/清理不影响共享域；`close()` 仅在自建连接时关闭句柄（共享连接由 `SQLiteStorage.close()` 统一负责）。

## 涉及新增文件
- `src/storage/sqlite-memory-store.ts`
- `src/storage/memory-store-inmemory.ts`
- `test/storage/memory-store.test.ts`（同一套契约测试跑遍 SQLite 与 InMemory 两个实现）

## 验收标准
- SQLite 与 InMemory 均通过统一 `IMemoryStorage` 契约测试（CRUD、多 Tag 去重、`any`/`all` 模式、2 字中文词检索、FTS5 特殊字符安全、BM25 排序、IDF 统计、事务回滚、幂等去重、跨 Scope 严格隔离）。
- 共享连接与独立 `memoryDbPath` 两种模式均可正常初始化、读写与安全关闭。
- `pnpm test` 对应套件全绿。
