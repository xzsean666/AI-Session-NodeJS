# TASK-028: 定义公共外部知识缓存类型与 InMemory / SQLite 存储

## 状态

DONE

## 依赖

TASK-027

## 目标

为统一的公共外部知识缓存池（`client.knowledge.cache`，底层 `ai_ext_cache_*`）定义领域类型、TTL 档位常量与存储接口，并实现 `InMemoryExternalCacheStore`（纯 runtime-agnostic）与 `SQLiteExternalCacheStore`（`ai_ext_cache_entries` + External Content FTS5 `ai_ext_cache_fts`）。

## 允许修改范围

- `src/types/external-cache.ts`
- `src/types/knowledge.ts`
- `src/types/session.ts`
- `src/cache/response-cache.ts`（仅导出已有 `stableStringify` 复用）
- `src/storage/external-cache-store-interface.ts`
- `src/storage/external-cache-store-inmemory.ts`
- `src/storage/sqlite-external-cache-store.ts`

## 交付要求

1. 定义 `ExternalCacheVolatility`（`realtime | short | medium | evergreen`）、默认 TTL 档位（`short`: 软 1 天/硬 7 天；`medium`: 软 14 天/硬 90 天；`evergreen`: 软 180 天/硬 365 天；`realtime`: 不入库）。
2. 定义 `ToolKnowledgeCacheOptions`、`McpKnowledgeCacheOptions`、`SessionExternalCacheOptions`、`ExternalCacheEntry`、`ExternalCacheSearchResult` 与 `ExternalCacheStats`。
3. 实现 `InMemoryExternalCacheStore`（零 `node:` 依赖）与 `SQLiteExternalCacheStore`（与 `ai_kb_*`、`ai_tag_kb_*`、`ai_memories_*` 物理隔离；支持 `exact lookup`、FTS5 `bm25()` + 关键词降级检索、按 `normalizedQuery` / 高重合 `sources` URL 覆盖合并、容量修剪与过期清理 `prune()`）。

## 验收标准

- `ai_ext_cache_entries` 与 `ai_ext_cache_fts` 独立建表且通过 External Content FTS5 触发器保持一致。
- Fresh / Stale / Expired 软硬过期状态计算精确。
- `InMemoryExternalCacheStore` 无任何 `node:*` 依赖。
