# Session State

## Current Goal

AI Session SDK — 第四阶段：统一双池知识库重构（`client.knowledge.kb` + `client.knowledge.tag` 物理隔离 + `createTool()` + `buildExternalContext()` + 去历史包袱）（**已完成**）

## Current Task

全部任务（`TASK-001` ~ `TASK-031`）已实现并验证完成。

## Status

DONE

## Completed

### 第五阶段：公共外部知识缓存池（TASK-028 ~ TASK-031，2026-12-25）
- **`TASK-028`**：新增 [src/types/external-cache.ts](../../src/types/external-cache.ts)、[src/knowledge/external-cache-utils.ts](../../src/knowledge/external-cache-utils.ts)、[src/storage/external-cache-store-interface.ts](../../src/storage/external-cache-store-interface.ts)、[src/storage/external-cache-store-inmemory.ts](../../src/storage/external-cache-store-inmemory.ts) 与 [src/storage/sqlite-external-cache-store.ts](../../src/storage/sqlite-external-cache-store.ts)（物理隔离 `ai_ext_cache_entries` + External Content FTS5 `ai_ext_cache_fts` + 自动同步触发器，`external_cache_storage` v1）。
- **`TASK-029`**：补齐 [src/provider/openai-responses.ts](../../src/provider/openai-responses.ts) 多 `queries` 解析（保持单 `query` 向后兼容）与 [src/session/session-streaming.ts](../../src/session/session-streaming.ts) `searchEvents` 累积；新增 [src/knowledge/external-cache-extractor.ts](../../src/knowledge/external-cache-extractor.ts)（复用 `MemoryStreamFilter` 实现 `<<<AI_WEB_CACHE>>>` 零泄漏剥离，及真搜索校验、URL 白名单交集、`isPublic` 与实时关键词过滤四重护栏）。
- **`TASK-030`**：新增 [src/knowledge/external-cache-service.ts](../../src/knowledge/external-cache-service.ts) 并挂载到 `client.knowledge.cache`；完成 `ToolSpec.knowledgeCache`、`McpAdapterOptions.knowledgeCache`（支持 `{ default, perTool }`）、Fresh 期 0ms 精确复用拦截、Stale 自动刷新、`SessionOptions.webCache` 保守模式 Pre-put RAG（`<retrieved_external_cache>` 临时容器）、独立 `createTool()`（默认 `query_external_cache`）及 `src/index.ts` / `src/core.ts` 导出。
- **`TASK-031`**：新增 [test/storage/external-cache-store.test.ts](../../test/storage/external-cache-store.test.ts) 与 [test/knowledge/external-cache-integration.test.ts](../../test/knowledge/external-cache-integration.test.ts)，同步 `docs/AI/SKILL.md`、`docs/AI/AI_REFERENCE.md`、`docs/AI/ARCHITECTURE.md`、`docs/AI/TASK_INDEX.md`；`typecheck`、`typecheck:test`、`build`、`lint`、`test` 全量通过，`dist/core.mjs` / `dist/core.js` 零 `node:` 导入。

### 四项非阻塞边界全量升级（2026-12-23）
- **外部存储全生态对齐**：新增零依赖纯 runtime-agnostic `PostgresMemoryStorage`（`JSONB` + 生成式 `tsvector` + `GIN`）、`IAsyncKnowledgeStore` 接口、`D1KnowledgeStore`（真 `node:sqlite` 引擎实测通过）与 `PostgresKnowledgeStore`，全部导出于 `ai-session` 与 `ai-session/core`。
- **协议与多模态扩展**：新增 OpenAI **Responses API**（[src/provider/openai-responses.ts](../../src/provider/openai-responses.ts)，`apiMode: "responses"` 支持 `chat` 与流式 SSE）；`MessageContentPart` 新增 `DocumentContentPart`（PDF/文档）与 `AudioContentPart`（`createDocumentPart` / `createAudioPart` 跨三大 Provider 翻译）；`AnthropicProvider` 新增历史倒数第二轮 `cache_control: { type: "ephemeral" }` 断点。
- **测试与静态检查**：新增 [test/storage/d1-knowledge-real-sqlite.test.ts](../../test/storage/d1-knowledge-real-sqlite.test.ts) 与 [test/integration/protocol-and-stores-upgrade.test.ts](../../test/integration/protocol-and-stores-upgrade.test.ts)（已移除 `.github/workflows/ci.yml` 中未实际连接的空转 PG/Redis 容器以保持 CI 高效）。
- **代码严格度与模块化**：清理 30+ 处 `any` 并将 `eslint.config.mjs` 的 `@typescript-eslint/no-explicit-any` 升至 `"warn"`；抽离 [src/provider/load-balancer-targets.ts](../../src/provider/load-balancer-targets.ts)（`load-balanced-provider.ts` 908 → 789 行）与 [src/memory/memory-export.ts](../../src/memory/memory-export.ts)（`memory-manager.ts` 1012 → 980 行）。

### 高性价比收尾优化（无内置 Embedding，2026-12-23）
- **工具超时真取消**：`runWithOptionalTimeout()`（[src/session/session-helpers.ts](../../src/session/session-helpers.ts)）为每个工具创建独立 `AbortController` 并与父 `signal` 联动，超时时主动 `abort()` 传递给 `execute()` 的 `context.signal`。
- **全链路 Token 校准复用**：抽取 `estimatePromptTokens()`，`chat()`、`chatJson()` 与 `stream()`/`chatStream()` 全部在收到 `usage.promptTokens` 后回写 `ContextManager.recordActualUsage()`。
- **Prompt Caching 对称性与强化**：`AIClientOptions` 新增顶层 `cacheControl?: boolean`；`AnthropicProvider` 在 `cacheControl: true` 时同步为最后一个 tool 定义注入 `cache_control: { type: "ephemeral" }`。
- **Gemini `$ref` 内联展开**：`sanitizeGeminiSchema()` 支持安全展开本地 `#/$defs/...` 与 `#/definitions/...` 引用（含环检测）。
- **`node -e` 兼容修复**：`loadNodeSqlite()` 检查 `path.isAbsolute(__filename)`，修复 `node -e` 中 `__filename === "[eval]"` 导致的 `createRequire` 报错。
- **文档全面同步**：更新 `README.md`、`README.zh-CN.md`（修正过期 `system: { path }` 描述）、`docs/AI/ARCHITECTURE.md`、`docs/AI/AI_REFERENCE.md` 与 `test/integration/comprehensive-upgrade.test.ts`。

### 移除存储历史包袱（2026-12-23）
- 移除 `SQLiteStorage`、`D1Storage`、`PostgresStorage` 中的旧版 `ALTER TABLE` / `PRAGMA table_info` / `json_extract` 迁移垫片、`DROP INDEX IF EXISTS idx_ai_session_messages_lookup` 与 `appendMessages()` 的 `migratedLegacy` 分支；统一以规范化 `*_messages` 表作为唯一消息真相来源。
- 更新 [test/integration/otel-and-message-rows.test.ts](../../test/integration/otel-and-message-rows.test.ts) 与 [docs/AI/AI_REFERENCE.md](AI_REFERENCE.md)。

### D1 / Postgres 分布式与边缘存储对等升级（2026-12-23）
- **`D1Storage`（[src/storage/d1-storage.ts](../../src/storage/d1-storage.ts)）**：与 `SQLiteStorage` v3 完全对齐——独立 `version` 列（含自动迁移）、规范化追加式 `ai_session_messages`（级联 FK）、`db.batch()` 原子批提交、`appendMessages()`、`getMessageRowCount()`、`pruneInactiveSessions()`、`listSessions()` 批量加载消除 N+1。
- **`PostgresStorage`（[src/storage/postgres-storage.ts](../../src/storage/postgres-storage.ts)）**：独立 `version BIGINT` 列、规范化 `JSONB` `ai_session_messages`（级联 FK）、可选 `pool.connect()` 事务封装、`appendMessages()`、`getMessageRowCount()`、`pruneInactiveSessions()`、`ANY($2)` 批量加载。
- **`D1MemoryStorage`（[src/storage/d1-memory-store.ts](../../src/storage/d1-memory-store.ts)）**：零依赖、纯 runtime-agnostic（导出于 `ai-session` 与 `ai-session/core`），完整实现 `IMemoryStorage`（`ai_memories*` 表族、可选 `ai_memories_fts` + `LIKE` 降级、`batch()`、`pruneEvents()`、`rebuildFTS()`）。
- **测试**：新增 [test/storage/d1-real-sqlite.test.ts](../../test/storage/d1-real-sqlite.test.ts)，用真实 `node:sqlite` 包装 `D1LikeDatabase` 端到端实测 `D1Storage` 与 `D1MemoryStorage` + `MemoryManager`（零 fake SQL mock）。同步更新 [test/storage/adapters.test.ts](../../test/storage/adapters.test.ts)、[docs/AI/AI_REFERENCE.md](../../docs/AI/AI_REFERENCE.md)、[docs/cloudflare-workers.md](../../docs/cloudflare-workers.md)。

### SQLite 全栈深度优化（2026-12-23）
- **`sqlite-utils.ts` 统一收口**：新增 `applySQLitePragmas()`（WAL、`busy_timeout=5000`、`synchronous=NORMAL`、`cache_size=-64000`、`temp_store=MEMORY`、`mmap_size=268435456`、`foreign_keys=ON`）、`checkpointSQLite()`、`optimizeSQLite()`、`vacuumSQLite()`、`getSQLiteFileStats()`、`normalizeFtsTokenizer()`、`computeFastPrefixFingerprint()`。
- **`SQLiteStorage`（`session_storage` v3）**：复用 `StatementCache(128)` 与 `runInTransaction()`；`ai_sessions` 新增独立 `version` 列（含旧库自动迁移与回填，告别 `json_extract` CAS）；`ai_session_messages` 补充级联外键并移除重复索引 `idx_ai_session_messages_lookup`；`syncSessionMessages()` 新增前缀双哈希快速路径 + 单行边界校验（仍检出中间消息原地修改）；新增 `pruneInactiveSessions()`、`getStorageStats()`、`checkpoint()`、`optimize()`、`vacuum()`。
- **`SQLiteKnowledgeStore`（`knowledge_storage` v2）**：`StatementCache` 限容 128；全表补齐级联外键；`ai_kb_fts` / `ai_tag_kb_fts` 升级为 **External Content FTS5 + `AFTER INSERT/DELETE/UPDATE` 触发器**（消除原文双写与全表扫描删除），并支持可选 `tokenizer: "unicode61" | "trigram"`、`rebuildFTS()`、`optimize()`。
- **`SQLiteMemoryStorage`（`persistent_memory` v3）**：`ai_memories_fts` 改为 `rowid` 对齐整数 Join/删除，支持可选 `tokenizer: "unicode61" | "trigram"`；新增 `pruneEvents({ olderThanMs, maxEvents })` 与 `optimize()`。
- **测试**：新增 [test/storage/sqlite-overhaul.test.ts](../../test/storage/sqlite-overhaul.test.ts)，同步更新既有 schema 版本断言。

### 全面架构与能力升级（2026-12-23）
- **Token 明细与主动 Prompt Caching**：`Usage` 新增 `cachedTokens`、`cacheCreationTokens`、`reasoningTokens`，覆盖 `OpenAICompatibleProvider`（chat/stream）、`AnthropicProvider`（chat/stream）、`GeminiProvider` 与 `createOTelHooks()`；新增 `cacheControl?: boolean` 支持 Anthropic `cache_control: { type: "ephemeral" }` 显式断点，并纳入 `ResponseCache.generateKey()`。
- **跨 Provider 原生 `chatJson`**：`ProviderChatRequest` 新增 `responseFormat`，`SessionJsonOptions` 新增 `schemaName`/`strict`/`structuredOutput`；移除 `protocol === "openai"` 硬编码，OpenAI 兼容（含自定义协议名）自动发 `json_schema`/`json_object`，Gemini 自动发 `responseMimeType` + 清理后 `responseSchema`。
- **并行工具执行与超时**：新增 `executeToolCallsBatch()`、`parallelToolCalls`（默认 `true`，保持原始结果顺序）与 `toolTimeoutMs`，覆盖 `Session.chat()` 与 `Session.stream({ autoExecuteTools: true })`。
- **动态 Token 估算校准**：`ContextManager` 新增 `recordActualUsage()` / `getCalibrationFactor()`（限幅 `[0.5, 2.5]` EMA），由 `Session.chat()` 自动回写。
- **纯运行时无关 `MemoryManager`**：抽离 [src/memory/fs-mirror.ts](../../src/memory/fs-mirror.ts)（`nodeMemoryFsMirrorAdapter`），哈希改用纯 JS `sha256Hex`，`MemoryManager` 零 `node:*` 依赖并正式导出至 `ai-session/core`。
- **工程与文档修复**：`CachedStorage` 支持 `logger` 替代硬编码 `console.warn`；`package.json` `exports` 补齐 `"./package.json"`；修复 `docs/cloudflare-workers.md` D1 建表 SQL 缺失 `created_at` 列；新增 [test/integration/comprehensive-upgrade.test.ts](../../test/integration/comprehensive-upgrade.test.ts)。

### 高性价比零依赖 DX 能力增强（2026-12-23）
- **MCP 鸭子类型适配器**（[src/tools/mcp-adapter.ts](../../src/tools/mcp-adapter.ts)）：零依赖 `fromMcpClient(client, { include, exclude, prefix, timeoutMs, transformResult })`，同时导出于 `ai-session` 与 `ai-session/core`。
- **多模态图片对齐**（[src/provider/multimodal.ts](../../src/provider/multimodal.ts)）：纯 runtime-agnostic `parseDataUrl()`、`bytesToBase64()`、`createImagePart()`，`AnthropicProvider` 与 `GeminiProvider` 复用统一解析。
- **历史大图自动瘦身**（[src/context/image-trimmer.ts](../../src/context/image-trimmer.ts)）：导出 `pruneHistoricalImages()`，`ContextManagerOptions` 新增可选 `keepRecentImageMessages` 与 `omittedImagePlaceholder`（仅投影副本替换，不篡改持久化历史）。
- **流式可选工具循环**（`src/session/session-streaming.ts`）：`SessionChatOptions.autoExecuteTools?: boolean`（默认 `false`）与 `ProviderChunkResponse.toolEvent?: StreamToolEvent`，支持多轮流式吐字 + 工具执行 + `argumentsParseError`/`AbortSignal`/`persistToolsOnError` 安全保护。
- **测试**：新增 [test/integration/high-value-dx-features.test.ts](../../test/integration/high-value-dx-features.test.ts)，同步更新 `docs/AI/AI_REFERENCE.md`、`docs/AI/SKILL.md`。

### 可维护性拆分与包体优化（2026-12-23）
- **包体与 Tree-Shaking**：`tsup.config.ts` 拆分为 `index`（`platform: "node"`, `target: "node20"`）与 `core`（`platform: "neutral"`, `target: "es2022"`, `treeshake: true`）双配置，开启 `minify: true`、`sourcemap: false`；`package.json` 添加精确 `"sideEffects": ["./dist/index.js", "./dist/index.mjs"]` 与 `"files": ["dist", "!dist/**/*.map"]`。`dist/` 总体积从 5.6 MB 降至 1.5 MB（-73%），`index.mjs` 524 KB → 275 KB（gzip ~74.5 KB），`core.mjs` 370 KB → 185 KB（gzip ~53.8 KB）。
- **测试类型检查闭环**：新增 `tsconfig.test.json` 与 `pnpm run typecheck:test` 脚本并接入 `.github/workflows/ci.yml`，修复 `test/` 中全部 79 个历史 TypeScript 类型错误（0 errors）。
- **大文件模块化瘦身**（公共 API 与零 `node:` `core` 隔离 100% 保持）：
  - `src/session/session.ts`（1811 → **943** 行）：抽离 `session-json.ts`、`session-streaming.ts`、`session-export.ts`。
  - `src/storage/sqlite-utils.ts`（新增 110 行）：复用 `loadNodeSqlite`、`openSQLiteDatabase`、`StatementCache`、`runInTransaction`。
  - `src/storage/sqlite-knowledge-store.ts`（1463 → **235** 行）：抽离 `sqlite-knowledge-schema.ts`、`sqlite-knowledge-kb.ts`、`sqlite-knowledge-tag.ts`。
  - `src/storage/sqlite-memory-store.ts`（1385 → **580** 行）：抽离 `sqlite-memory-schema.ts`、`sqlite-memory-search.ts`。
  - `src/knowledge/knowledge-service.ts`（1287 → **720** 行）：抽离 `knowledge-search.ts`、`knowledge-tool.ts`。

### 全量安全、一致性与性能优化审计修复（2026-12-23）
- **Provider / Cache / Telemetry**：修复 `CachedProvider.chatStream()` 丢失 `toolCalls`/`stopReason`；`ResponseCache.generateKey()` 纳入 `provider.getCacheIdentity()` 与 `pinnedTarget` 防跨模型/端点碰撞；`stableStringify()` 修复 `undefined`/内置对象/循环引用；`iterateSSEEvents()` 提前退出时调用 `reader.cancel()`、刷新 UTF-8 尾部并消除 $O(L^2)$ 切片；`fetchWithRetry()` 增加 `529` 重试、`parseRetryAfter()` `.trim()` 与 `onRetry` URL 脱敏；新增 `redactUrl`/`appendEndpointUrl`/`mergeHeaders`；修复 OpenAI/Gemini HTTP 200 错误载荷静默吞错、OpenAI 流式重复 `done: true`、Gemini `generationConfig` 覆盖与 `thoughtsTokenCount` 漏算、Anthropic `thinking`/`toolChoice: "none"` 400、工具参数 JSON 解析失败标记 `argumentsParseError`；`LoadBalancedProvider` 复合键 `(userId, sessionId)` 隔离、动态 `maxRetries`、身份校验、`updateTargets()` 重映射 `metrics`、流式完成后再记成功与 401 同 bad key 跳过；`otel.ts` 支持 `requestId` 精确匹配、`onRequestCancel` 与移除高基数 `user_id` metric label。
- **Storage / Memory / Knowledge**：修复 `SQLiteStorage.clear()` 遗漏 `ai_session_messages`、`syncSessionMessages()` 中间消息变更检测、`appendMessages()` 同步 `$.updatedAt` 与 legacy 迁移、`listSessions()` 批量加载消除 N+1 与 `(user_id, updated_at/created_at)` 索引；统一所有后端 CAS 在 `expectedVersion > 0` 且行不存在时抛 `ConflictError`；`PostgresStorage` 改用 `::bigint`；`CachedStorage` 加 per-key epoch 防脏读回填并拦截 `appendMessages`/`clear`；`RedisStorage` 原子 `UPDATE_LUA_SCRIPT`、批量 `sRem`、索引 TTL 续期与可选 `clusterSafeHashTag`；`SQLiteMemoryStorage` 有界 LRU statement/IDF 缓存、FTS 跨租户饥饿修复（单次 fast path + 低命中安全扩容）、`findByContentHash`/IDF 过滤过期记录与 `list()` 批量加载；`SQLiteKnowledgeStore`/`InMemoryKnowledgeStore` 白名单过滤 `listTagDocuments()`、空数组 `deleteTagDocument()` no-op、同 scope 跨标签覆盖拒绝、`LIKE` 转义与 1 字符 FTS 过滤；`MemoryStreamFilter` CommonMark 围栏、`maxCaptureChars` 上限与标签校验；`MemoryExtractor`/`MemoryRetriever`/`KnowledgeService` Prompt Injection 与 `vectorSearch` 白名单加固；`MemoryManager` `trackExtraction()`/`flush()`、镜像路径穿越防护与 `import()` 默认校验；`fs-sync.ts` 段匹配忽略、symlink 逃逸防护与 5MB 上限；`markdown-chunker.ts` 线性图片剥离与 `code-skeleton.ts` 字符串/注释感知括号计数。
- **Session / Client / Context / Compact**：修复 `ensureLoaded()` 与 `clearCachedVersion()` 逻辑反转导致已删会话复活；`chatJson()` 透传 `noCache: true`、独立 `parseTolerantJson()`、跳过 inline 记忆指令与默认 `execute` 工具；`chatStream()`/`stream()` `requestId` 与 `onRequestCancel` 闭环、消除持久化失败重复 `partialAssistant`、修复 `flushed` chunk 误取消与并发覆写；工具循环校验 `argumentsParseError` 与 `AbortSignal`、触达 `maxToolRounds` 剥离持久化悬空 `toolCalls`；完整快照/回滚与 `delete()`/`reload()`/`fork()` 加锁；`AIClient` 修复 `LoadBalancedProviderOptions` 顶层字段被覆盖与 SQLite 降级告警；`ContextManager` 支持 `reservedSystemTokens`、`signal` 透传、超大工具批成对丢弃；`summarizeConversation()` 长度截断保护与默认 `maxTokens: 1024`；`token-estimator.ts` 扩展 CJK 范围与对象安全序列化。
- **工程化与文档**：`package.json` 排除 `dist/**/*.map` 缩减发布包体积 >60%；同步更新 `docs/AI/SKILL.md`、`docs/AI/AI_REFERENCE.md`。

### 统一双池知识库重构（TASK-023 ~ TASK-027，2026-12-23）
- **`TASK-023`**：新增 [src/types/knowledge.ts](../../src/types/knowledge.ts)、[src/knowledge/query-utils.ts](../../src/knowledge/query-utils.ts)、[src/storage/knowledge-store-interface.ts](../../src/storage/knowledge-store-interface.ts)、[src/storage/knowledge-store-inmemory.ts](../../src/storage/knowledge-store-inmemory.ts)（纯 runtime-agnostic，零 `node:` 依赖）。
- **`TASK-024`**：新增 [src/storage/sqlite-knowledge-store.ts](../../src/storage/sqlite-knowledge-store.ts)（物理隔离 `ai_kb_*` + `ai_kb_fts` 与 `ai_tag_kb_*` + `ai_tag_kb_fts`，`ai_schema_migrations` 独立记录 `knowledge_storage` v1），清理 `SQLiteStorage` 旧 `ai_knowledge_*` 表与遗留方法。
- **`TASK-025`**：新增 [src/knowledge/knowledge-service.ts](../../src/knowledge/knowledge-service.ts) 与 [src/knowledge/fs-sync.ts](../../src/knowledge/fs-sync.ts)，删除旧 `src/knowledge/knowledge-manager.ts`；支持 `.kb` / `.tag` 双池管理、公开 `search()` / `buildContext()` / `listAvailableSources()`、以及通用模型无关的 `createTool()`（服务端白名单强校验交集）。
- **`TASK-026`**：集成 `AIClient.knowledge`（懒加载并自动解包 `CachedStorage`）、`AIClient.buildExternalContext()`、`SessionOptions.system` 收敛为纯 `string`、新增 `SessionOptions.knowledge`（含 `readTags` 自动标记 `noCache: true`）、移除 `Session.registerKnowledgeFactory`、`getHealth().knowledge` 与 `onKnowledgeSearch` hook；同步更新 `src/index.ts` 与 `src/core.ts`。
- **`TASK-027`**：新增 [test/storage/knowledge-store.test.ts](../../test/storage/knowledge-store.test.ts) 与 [test/knowledge/knowledge-service.test.ts](../../test/knowledge/knowledge-service.test.ts)，迁移相关集成测试与示例，并同步更新 `docs/AI/SKILL.md`、`docs/AI/AI_REFERENCE.md`、`docs/AI/ARCHITECTURE.md`、`docs/cloudflare-workers.md`、`README.md`、`README.zh-CN.md`。

### 生产加固与 AI 友好化优化（2026-12-22）
- 新增 AI 友好文档体系：`docs/AI/SKILL.md`、`docs/AI/AI_REFERENCE.md`、`AGENTS.md`、`llms.txt`，并在 `docs/AI_AGENT_PROMPT.md` / `AGENTS.md` 固化文档同步规则；修复 `docs/cloudflare-workers.md`、`docs/AI/ARCHITECTURE.md`、`docs/AI/GOAL.md` 中的过期字段与状态。
- 新增 `ConflictError`（继承 `StorageError`）、`SessionData.version` 与可选 `IStorage.compareAndSwapSession(session, expectedVersion?)`，并在 `MemoryStorage`、`SQLiteStorage`、`D1Storage`、`PostgresStorage`、`RedisStorage`（支持 Lua `EVAL` 原子脚本及降级）与 `CachedStorage`（冲突时自动淘汰 L1 缓存）全量实现。
- 将 `Session` 的实例级 `opLock` 升级为 `WeakMap<IStorage, Map<string, Promise<void>>>` 键控互斥锁与已提交版本追踪，解决同进程多 `Session` 实例并发竞争与跨进程静默覆盖问题。
- 新增 `SessionOptions.optimisticLocking`（默认 `true`）与 `SessionOptions.persistToolsOnError`（默认 `true`，避免多轮工具调用后续轮次失败时抹掉已执行的副作用工具历史）。
- 修复 `ContextManager.buildContext()` 反向 Token 预算裁剪未保护工具调用配对边界的问题（自动回拉所属 `assistant(toolCalls)`，并剔除历史头部已损坏的孤立 `role: "tool"`）。
- `RedisStorage.listSessions()` 的 `mGet` / `mget` 改为按 500 条分批执行，避免大集合参数上限或 V8 调用栈溢出。
- 新增回归测试 [test/integration/production-hardening.test.ts](../../test/integration/production-hardening.test.ts)（14 项用例）与文档一致性守卫 [test/docs-consistency.test.ts](../../test/docs-consistency.test.ts)。
- 摘要压缩 `summarizeConversation()` 新增可选 `SummarizeConversationOptions`（默认 `reasoning: false`，`ContextManager` 自动透传 `sessionId`/`userId`）；`AIClient.deleteSession()` 同步调用 `Session.clearCachedVersion()` 清理进程内版本缓存。
- 拆分 `src/session/session.ts`（1818 → 1477 行），抽离 `session-locks.ts`、`session-memory.ts`、`session-turn.ts`（公共 API 零变更）。
- `SQLiteStorage` 升级至 `session_storage` schema v2：新增追加式行级消息表 `ai_session_messages`（`ai_sessions.data` 仅存轻量信封，`saveSession`/`compareAndSwapSession`/`updateSession` 走事务内 O(delta) 增量同步，支持 `appendMessages()`、`getMessageRowCount()`、消息行搜索与旧版内嵌 JSON 透明回退迁移）。
- 新增零运行时依赖 OpenTelemetry 桥接 [src/telemetry/otel.ts](../../src/telemetry/otel.ts)（导出 `createOTelHooks` 与 `OTel*Like` 类型，同时支持 `ai-session` 与 `ai-session/core`）。
- 接入 ESLint 10（`eslint.config.mjs`）与 Prettier 3（`.prettierrc.json`）开发工具链，新增 `lint` / `format` / `format:check` 脚本；新增测试 [test/integration/otel-and-message-rows.test.ts](../../test/integration/otel-and-message-rows.test.ts)。

### 已上线基线（TASK-001 ~ TASK-014）
- 多协议 Provider 适配器（OpenAI Compatible / Anthropic / Gemini）、负载均衡与 Session Pinning（ADR-011）
- 默认 `node:sqlite` 原生持久化（`./data/ai-session.db`）、`MemoryStorage`、`CachedStorage`、`ResponseCache`
- Markdown/代码知识库分块、增量缓存与 FTS5 RAG
- 全链路零分配 Token 估算与性能优化（ADR-012）

### 本次完成交付（TASK-015 ~ TASK-022）
- **`TASK-015`**：新增 [src/types/memory.ts](../../src/types/memory.ts)、[src/memory/tag-utils.ts](../../src/memory/tag-utils.ts)、[src/storage/memory-storage-interface.ts](../../src/storage/memory-storage-interface.ts)（Scoped Tag 权限模型、`readTags`/`writeTags`、`allowSharedWrite: false` 默认门禁、关键词归一化与停用词过滤）。
- **`TASK-021`**：存量代码审计优化——`SQLiteStorage` 补齐 `bm25()` 排序、`getRawDatabase()`、`PRAGMA user_version`、`PRAGMA foreign_keys = ON`、`getKnowledgeStats()`；`CachedStorage` 修复 `loadSession()` Cache Miss LRU 淘汰；`ResponseCache`/`CachedProvider` 跳过 `noCache` 哈希并保留 `target`；`sleepWithSignal()` 清理 `abort` 监听；`Session` 抽取 `buildTurnRequest()` 并为 `chatStream()` 落盘加锁。
- **`TASK-016`**：新增 [src/storage/sqlite-memory-store.ts](../../src/storage/sqlite-memory-store.ts) 与 [src/storage/memory-store-inmemory.ts](../../src/storage/memory-store-inmemory.ts)（双索引 + 覆盖索引范围查询 + FTS5 `bm25()` + 跨 Scope 物理隔离 + IDF 缓存 + 共享/独立连接模式）。
- **`TASK-017`**：新增 [src/memory/memory-stream-filter.ts](../../src/memory/memory-stream-filter.ts)（支持嵌套标签深度计数的零泄露流式状态机、Markdown 代码围栏保护、`stripMemoryBlock`）与 [src/memory/memory-extractor.ts](../../src/memory/memory-extractor.ts)（`InlineMemoryExtractor` 默认 + `AsyncMemoryExtractor` 扩展位 + OWASP ASI06 写校验）。
- **`TASK-018`**：新增 [src/memory/memory-retriever.ts](../../src/memory/memory-retriever.ts)（IDF 剪枝 + 三路 RRF `k=60` + 分级 Ebbinghaus 衰减 + 硬上限 + `<retrieved_memory_context>` 安全容器）与 [src/memory/memory-manager.ts](../../src/memory/memory-manager.ts)（串行队列、L1 去重、L2 `supersede`、单分区 `consolidate()`、可选 `mirrorDir`）。
- **`TASK-019`**：完成 `Session`、`AIClient` 与 `SessionOptions`/`SessionData` 深度集成（Flag 启动、`ephemeral-context` KV Cache 友好注入、`noCache: true`、`remember()`/`recall()`/`flushMemory()`/`closeAsync()`、`loadSession()` 跨重启还原）。
- **`TASK-020`**：完成 1,200 组随机分片 Fuzz 零泄露验证、OWASP ASI06 注入/越权/Fail-Open 对抗测试、LOCOMO 风格回放、2,000 条记忆检索基准（**P50 1.51ms / P95 7.17ms / Max 9.95ms**）与 10 并发 Session 写压测。
- **`TASK-022`**：更新 [src/index.ts](../../src/index.ts) 公共导出，新增 [examples/persistent-memory.ts](../../examples/persistent-memory.ts)，同步更新 `README.md`、`docs/cloudflare-workers.md`（补充 `D1MemoryStorage` + `Vectorize` Phase 3 指南）、`docs/AI/ARCHITECTURE.md`、`docs/AI/DECISIONS.md`（ADR-013/014 已验证）、`docs/AI/TASK_INDEX.md`。

## Verification

- `pnpm run typecheck`: PASS（0 errors）
- `pnpm run build`: PASS（ESM / CJS / `.d.ts` / `.d.mts` 完整构建）
- `pnpm run lint`: PASS（0 errors，0 warnings；已接入 `.github/workflows/ci.yml`）
- `pnpm test`: **41 / 41 active test files passed (1 skipped), 279 passed / 10 skipped**
- `ai-session/core` bundle check: zero `node:` imports in `dist/core.mjs` / `dist/core.js`
- 2,000 条记忆检索基准：`P50 = 1.51ms`, `P95 = 7.17ms`, `Max = 9.95ms`（< 10ms 目标达成）
- 流式零泄露 Fuzz：1,200 / 1,200 用例 0 泄露、100% 正文无损
- 运行时依赖：零新增（Zero Runtime Dependencies）

## Open Issues

- 无阻塞项。
