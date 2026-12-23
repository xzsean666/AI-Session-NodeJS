# TASK-023: 统一知识库领域类型、`IKnowledgeStore` 双池接口与 `InMemoryKnowledgeStore`

## 状态

DONE

## 依赖

无

## 目标

建立零历史包袱、跨 Runtime（`ai-session/core` 纯净无 `node:` 依赖）的统一知识库类型体系与存储抽象，在数据模型层彻底物理隔离「应用级命名知识库池（`kb`）」与「多租户 Scoped Tag 知识库池（`tag`）」。

## 允许修改范围

- `src/types/knowledge.ts`（新增）
- `src/storage/knowledge-store-interface.ts`（新增）
- `src/storage/knowledge-store-inmemory.ts`（新增）
- `src/knowledge/query-utils.ts`（新增，纯查询分词/扩展/RRF/TOC 工具）

## 交付要求

1. 定义 `KnowledgePool`、`KnowledgeMode`、`KnowledgeChunkRecord`、`ScoredKnowledgeChunk`、`KnowledgeSourceInfo`、`KnowledgeDocumentRecord`、`KnowledgeSearchOptions`、`KnowledgeBuildContextOptions`、`KnowledgeContextResult`、`KnowledgeToolOptions`、`SessionKnowledgeOptions`、`ExternalContextOptions`、`ExternalContextResult`、`KnowledgeStats`、`KnowledgeConfig`。
2. 定义 `IKnowledgeStore` 接口，明确区分 `kb` 池方法与 `tag` 池方法，确保无跨池隐式扫描。
3. 实现 `InMemoryKnowledgeStore`（可用于 Cloudflare Workers / 测试 / 内存回退），双池独立 `Map`，支持 CJK 2-gram/3-gram 与英文关键词匹配打分。
4. 确保以上模块零 `node:*` 导入，可安全由 `ai-session/core` 导出。

## 验收标准

- `ai-session/core` 构建产物零 `node:` 导入。
- `InMemoryKnowledgeStore` 双池隔离与跨用户 Tag 隔离通过单元测试。
