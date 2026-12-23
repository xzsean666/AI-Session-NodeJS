# TASK-024: 实现 `SQLiteKnowledgeStore` 双池持久化并清理旧 `ai_knowledge_*` 遗留

## 状态

DONE

## 依赖

TASK-023

## 目标

使用 `node:sqlite` 实现物理隔离的双池知识库存储 `SQLiteKnowledgeStore`，共享 `SQLiteStorage` 连接（亦支持独立 `knowledgeDbPath`），同时移除 `SQLiteStorage` 中旧的单 `scope` `ai_knowledge_*` 表与遗留方法。

## 允许修改范围

- `src/storage/sqlite-knowledge-store.ts`（新增）
- `src/storage/sqlite-storage.ts`

## 交付要求

1. `ai_kb_*` 应用知识库池表：`ai_kb_sources`、`ai_kb_docs`、`ai_kb_chunks`、`ai_kb_fts`（含 `kb_id UNINDEXED`, `doc_id UNINDEXED`）。
2. `ai_tag_kb_*` 租户 Tag 知识库池表：`ai_tag_kb_sources`、`ai_tag_kb_docs`、`ai_tag_kb_doc_tags`、`ai_tag_kb_chunks`、`ai_tag_kb_chunk_tags`、`ai_tag_kb_fts`（含 `scope UNINDEXED`, `doc_id UNINDEXED`）。
3. `ai_schema_migrations` 独立记录 `component = 'knowledge_storage'`, `version = 1`。
4. 所有查询强制按 `kb_id` 或 `(scope, tag)` 列表白名单过滤，杜绝无 scope 全表扫描。
5. 所有写入/删除在 `BEGIN IMMEDIATE` 事务内原子更新主表、Tag 关联表与 FTS5 索引。
6. FTS5 不可用时自动降级到参数化关键词子串匹配 + 打分排序。
7. 清理 `SQLiteStorage` 中旧 `ai_knowledge_files`、`ai_knowledge_chunks`、`ai_knowledge_fts` 表与相关旧方法（`saveFileMeta`、`getFileMeta`、`getAllFileMetas`、`deleteFile`、`saveChunks`、`deleteChunksByFile`、`searchChunks`、`getAllChunks`、`getKnowledgeOutline`、`getKnowledgeStats`、`clearKnowledge`、`indexedFileCount`、`chunkCount`、`hasFTS5`）。

## 验收标准

- `ai_kb_*` 与 `ai_tag_kb_*` 物理表、FTS5 与删除完全隔离，无串读。
- `bm25()` 排序、特殊字符清洗、CJK 检索、降级模式、共享/独立 DB 连接均通过测试。
