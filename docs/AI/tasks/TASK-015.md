# TASK-015: 持久记忆核心类型体系、Scoped Tag 模型与 IMemoryStorage 接口定义

## 状态
- 状态：DONE
- 负责人：待定
- 依赖：无

## 目标
建立持久记忆系统的完整 TypeScript 契约层，固化生产级默认值、Scoped Tag 权限模型（私有 + 共享域分离）、读写分离配置以及可插拔的 `IMemoryStorage` 接口（兼容 Node.js `node:sqlite`、纯内存与未来 Cloudflare D1 / PostgreSQL）。

## 设计要点
1. **默认边界标签**：`DEFAULT_MEMORY_START_TAG = "<<<AI_MEMORY>>>"`，`DEFAULT_MEMORY_END_TAG = "<<<END_AI_MEMORY>>>"`（支持自定义与可选随机 `nonce` 后缀防伪造碰撞）。
2. **Scoped Tag 权限模型**（防多租户串数据与记忆投毒）：
   - 裸 Tag（如 `"coding"`）自动解析到当前用户的私有域：`{ scope: "user:<userId>", tag: "coding" }`。
   - 显式前缀 Tag：
     - `user:<userId>:<tag>`（仅允许访问自身 `userId`，越权访问抛出 `InvalidRequestError`）
     - `shared:<tag>`（全局共享域）
     - `org:<orgId>:<tag>` / `project:<projectId>:<tag>` / `team:<teamId>:<tag>`（团队/项目共享域）
   - 读写分离配置：`tags`（简写，读写同组）与 `readTags` / `writeTags`（显式分离）。
   - 安全门禁：`allowSharedWrite` 默认 **`false`**，未显式授权时禁止写入任何非私有域 Tag。
3. **默认生产级超参数常量**（对齐 LOCOMO / LongMemEval / Mem0 / Supermemory）：
   - `extractMode`: `"inline"`（预留 `"async"` 类型）
   - `injectionPosition`: `"ephemeral-context"`（可选 `"system-tail"`）
   - `topK`: `5`，`maxTopK`: `10`
   - `maxMemoryTokens`: `1200`
   - `maxCandidates`: `80`
   - `minScore`: `0.25`
   - `rrfK`: `60`
   - `recencyFloor`: `0.3`
   - 分级半衰期（天）：`episode: 14`, `fact: 30`, `decision: 60`, `preference: 180`, `rule: 180`, `pinned: Infinity`
   - `maxEntriesPerTag`: `1000`
   - 写入校验上限：`maxSummaryLength: 800`, `maxKeywordsPerMemory: 12`, `minKeywordLength: 2`, `maxKeywordLength: 32`, `minUserMessageLength: 4`, `minImportanceToStore: 0.2`

## 涉及新增/修改文件
- 新增 `src/types/memory.ts`：
  - `MemoryKind`、`MemoryStatus`、`MemoryScopeType`、`ParsedScopedTag`
  - `MemoryRecord`、`MemoryEvent`、`MemoryCandidate`、`ScoredMemory`
  - `MemoryExtractPayload`、`MemoryExtractMode`、`MemoryInjectionPosition`
  - `MemoryRetrievalOptions`、`MemoryRetentionOptions`、`MemorySecurityOptions`、`MemoryHooks`
  - `MemoryConfig`（`AIClientOptions` 全局级）与 `SessionMemoryOptions`（`SessionOptions` 会话级）
  - `IMemoryExtractor`、`MemoryVectorSearchFn`、`MemoryRerankerFn` 插件接口（为 Phase 3 语义检索/重排/异步副调用预留）
- 新增 `src/memory/tag-utils.ts`：
  - `parseScopedTag()`、`normalizeTagName()`、`resolveSessionTags()`（含 `readTags`/`writeTags`、`allowSharedWrite` 校验、`userId` 越权拦截、数量上限与非法字符校验）
  - `normalizeKeywords()`（停用词过滤、标点清洗、长度与数量限制、大小写统一）
- 新增 `src/storage/memory-storage-interface.ts`：
  - `IMemoryStorage` 接口：`init()`, `save()`, `getById()`, `update()`, `delete()`, `findByContentHash()`, `findBySourceMessage()`, `queryByKeywords()`, `queryByFTS()`, `getKeywordDocumentFrequencies()`, `list()`, `listTags()`, `getStats()`, `recordHits()`, `renameTag()`, `mergeTags()`, `clearTag()`, `pruneTag()`, `logEvent()`, `getEvents()`, `rebuildFTS()`, `close()`

## 验收标准
- `src/types/memory.ts` 完整覆盖所有字段并附清晰 JSDoc。
- `tag-utils.ts` 单元测试覆盖：裸 Tag 归属私有域、`shared:` / `project:` 解析、`allowSharedWrite: false` 拦截写入、`user:<otherId>` 越权拦截、超长/非法字符/去重、中文与英文关键词停用词归一化。
- `pnpm run typecheck` 通过。
