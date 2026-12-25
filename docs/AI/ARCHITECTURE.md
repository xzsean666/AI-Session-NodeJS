# AI Session SDK 架构

> 面向 AI/开发者的快速使用指南请见 [SKILL.md](SKILL.md)，高密度精确 API 速查请见 [AI_REFERENCE.md](AI_REFERENCE.md)。

## 1. 分层架构

```text
Application
    │
    ▼
AIClient (支持 options.cache 响应缓存 / options.storageCache 内存缓存)
    │
    ├── Session ─────────────── Storage (CachedStorage L1 内存 LRU ── SQLiteStorage / MemoryStorage)
    │     │
    │     └── ContextManager ──── CompactStrategy (Token 预算与长会话摘要压缩)
    │
    ├── knowledge (KnowledgeService) ── 双池物理隔离（SQLiteKnowledgeStore / InMemoryKnowledgeStore）
    │     ├── .kb  应用级命名池 (ai_kb_* + ai_kb_fts)
    │     └── .tag 多租户 Scoped Tag 池 (ai_tag_kb_* + ai_tag_kb_fts)
    │
    ├── memory (MemoryManager) ─────── 持久记忆池 (ai_memories_* + ai_memories_fts)
    │
    └── Provider 层 (CachedProvider 响应缓存)
                                       │
                                       ▼
                              LoadBalancedProvider (多 Key / 多 URL 负载均衡 + 429 冷却 + 故障重试)
                                       │
                          ┌────────────┼────────────┐
                          ▼            ▼            ▼
                       OpenAI      Anthropic      Gemini
                  (兼容 NIM/OpenRouter/DeepSeek/vLLM)
```

`AIClient` 是应用入口；`Session` 负责对话生命周期；`KnowledgeService`（`client.knowledge`）统一管理物理隔离的应用知识库池（`.kb`）与多租户 Scoped Tag 知识库池（`.tag`）；`MemoryManager`（`client.memory`）负责跨会话长期记忆；`ContextManager` 负责当前请求的上下文投影与自动压缩；`LoadBalancedProvider` 负责多节点与多密钥分流与容灾；`CachedProvider` 与 `CachedStorage` 负责响应与存储两级缓存加速。

## 2. 核心数据模型

### ProviderConfig / LoadBalancedProviderOptions

```text
protocol     API 协议类型，例如 openai、anthropic、gemini
baseUrl      单个 API 地址
baseUrls     多个 API 镜像节点地址列表（用于负载均衡与故障容灾）
apiKey       单个认证密钥
apiKeys      多个认证密钥列表（用于多账号配额轮询分流）
targets      完整端点列表（Array<{ baseUrl, apiKey, weight, headers }>）
loadBalance  负载均衡策略配置（strategy: 'round-robin' | 'random' | 'weighted', cooldownMs, maxRetries）
model        模型标识
```

### SessionData

```text
userId          上层业务提供的用户标识
sessionId       会话标识
systemContext   系统提示或系统上下文（支持动态知识库注入）
messages        完整历史消息（Message[]）
summary         最近一次 Compact 的摘要，可为空
metadata        扩展元数据
createdAt       创建时间戳
updatedAt       更新时间戳
```

### KnowledgeService（双池隔离）

```text
client.knowledge.kb   (ai_kb_*)     应用级命名知识库，按 kbId 隔离，支持目录增量同步/虚拟文件/文档 CRUD
client.knowledge.tag  (ai_tag_kb_*) 多租户 Tag 知识库，复用 Scoped Tag（user/shared/org/project/team），默认 allowSharedWrite=false
client.knowledge.createTool(...)    生成通用 ToolSpec（服务端白名单强校验交集）
client.buildExternalContext(...)    通用外部上下文拼装（知识库 + 长期记忆）
```

## 3. Session 请求流程（含 RAG 与两级缓存）

```text
session.chat(input)
    │
    ├── 1. load Session by userId + sessionId
    │       ├── L1 内存缓存命中: 0ms 立即返回
    │       └── L1 未命中: 从 SQLite 读取并回填 L1 缓存
    ├── 2. append user message to complete History
    ├── 3. 若配置了 SessionOptions.knowledge:
    │       ├── 按 kbs / readTags 白名单分别检索物理隔离的 ai_kb_* / ai_tag_kb_* 池
    │       ├── 含 readTags 时强制标记 noCache: true 防止跨租户响应缓存污染
    │       └── 组装 TOC 与相关分片生成 Dynamic System Prompt
    ├── 4. ContextManager 组装 system + summary + recent messages
    ├── 5. 检查 Context Token 预算:
    │       ├── 低于阈值: 直接继续
    │       └── 超过阈值: 通过统一 Provider 接口生成摘要 (Compact) 并更新 summary
    ├── 6. Provider 层处理:
    │       ├── CachedProvider 检查响应缓存:
    │       │     └── 命中: 直接返回或回放流 (0 Token 消耗)
    │       └── 未命中: LoadBalancedProvider 路由到健康节点:
    │             ├── 依据策略 (Round-Robin / Random / Weighted) 选择端点
    │             ├── 遇到 429 RateLimit: 标记该节点冷却 (默认 30s) 并自动 Failover 切换下一节点
    │             └── 遇到 5xx/网络故障: 自动切换到下一个可用节点重试
    ├── 7. append assistant response to complete History
    ├── 8. Storage (CachedStorage + SQLite) 持久化更新后的 Session
    └── 9. 返回 response 或 stream
```

## 4. 负载均衡与高可用架构 (Load Balancing & Failover)

- **`LoadBalancedProvider` 核心能力**：
  - **灵活输入规范化**：支持单 URL 多 Key、多 URL 单 Key、多 URL 多 Key 以及精细化的 `targets` 节点列表（`EndpointTarget[]`，使用 `baseUrl` 字段）。
  - **单模型家族聚合与中转容灾**：面向单一模型系列（如 OpenAI 模型族、NVIDIA NIM 模型族），统一管理官方直连端点、多个中转 API（Relay API）与聚合服务（OpenRouter 等），支持 target 级别模型标识覆盖。
  - **多种调度算法**：
    - `priority`（主备容灾模式）：始终优先第一条主力线路（如官方直连），遇到 429、5xx 或网络超时自动毫秒级降级至备用中转 API，主线路冷却期过后自动切回。
    - `round-robin`（默认轮询）：在可用健康节点中依次轮流分配请求。
    - `random`（随机分流）：在当前健康节点中随机抽取。
    - `weighted`（加权随机）：根据节点 `weight` 权重分配流量比例。
  - **429 限流主动冷却（Rate Limit Cooldown）**：
    - 当某 Key / 节点遭遇 429 频控限制时，自动打上冷却时间戳（默认 30 秒），冷却期内不再分配流量。
  - **会话亲和与端点锁定（Session Pinning & Sticky Session）**：
    - **Prompt / Prefix Cache 极致优化**：现代 LLM（Claude Prompt Caching, DeepSeek Prefix Caching, OpenAI Prompt Caching, vLLM PagedAttention）在多次对话打向同一节点时，能最大化命中 KV Cache，将 TTFT 延迟降低 80%+ 并节省 50%~90% Prompt Tokens 费用。
    - **自动亲和分配与锁定**：开启 `sessionAffinity: true`（或 `loadBalance.sessionAffinity: true`）时，系统通过负载均衡策略（如 round-robin）为新 Session 分配健康的 API 节点并自动锁定；后续该 Session 的所有 `chat` / `chatStream` 请求严格路由到该绑定节点。
    - **容灾自动重新绑定（Failover & Re-pinning）**：若被绑定的节点遭遇 429 限流或 5xx 故障，系统自动触发故障转移选出下一个健康节点重试，并在调用成功后将 Session 重新绑定（Re-pin）至新节点，保障高可用。
    - **持久化亲和度恢复**：Session 被绑定的节点信息会随 `SessionData.pinnedTarget` 持久化到 SQLite 等存储中，进程重启或通过 `client.loadSession()` 重新加载时，自动继承并激活原节点的亲和锁定。
    - **显式控制接口**：提供 `session.pinTarget(...)`、`session.unpinTarget()` 与 `session.getPinnedTargetInfo()`，允许业务按需手动锁定或解除绑定。
  - **无感动态热更新（Hot-Swapping Keys & URLs）**：
    - 提供 `provider.updateTargets(...)` 与 `provider.addTarget(...)` 方法，支持运行时在线轮换 API Key 与 Base URL，正在进行的会话、消息上下文与两级缓存均不受任何影响。

## 5. 多级缓存架构 (Multi-Tier Caching)

1. **响应级精确匹配缓存 (`ResponseCache` / `CachedProvider`)**：
   - 基于 `sha256(protocol, model, system, temperature, messages)` 计算确定性指纹。
   - 内置高性能 LRU 淘汰与 TTL 自动过期机制。
   - 相同问答直接 0ms 响应，0 Token 费用；支持流式响应透明回放。
   - 可通过 `options.cache: true` 一键开启，亦支持请求级别 `customOptions: { noCache: true }` 动态绕过。
2. **会话存储 L1 内存缓存 (`CachedStorage`)**：
   - 包装底层持久化存储（如 `SQLiteStorage`），在进程内存中维护热点活跃 Session 的 LRU 缓存。
   - 读会话直接从内存读取并深拷贝，避免重复的磁盘 I/O 与 JSON 反序列化开销。
   - 通过 `options.storageCache: true` 一键开启。
3. **知识库增量扫描缓存**：
   - 基于文件 `mtime` 和 `size` 比对，启动时对无变动文件 0ms 命中，免除重复切片和 FTS5 重建。

## 6. 知识库与本地 RAG 架构

- **Markdown 智能切片（Heading-Level Chunking）**：按 Markdown `# H1`、`## H2`、`### H3` 标题做语义切片，保留面包屑层级（如 `[01-order.md > 状态流转 > 规则2]`），并自动剥离 HTML 注释与图片链接噪音。
- **代码骨架化（Code Skeleton Extraction）**：自动提取 TypeScript/JavaScript 的 `interface`、`type` 与导出函数/类签名，移除函数体实现，降低 80% Token 占用。
- **SQLite 原生 FTS5 双池全文索引**：`ai_kb_fts`（含 `kb_id UNINDEXED`）与 `ai_tag_kb_fts`（含 `scope UNINDEXED`）物理隔离，默认 `bm25()` 排序，不可用时自动降级到参数化关键词/CJK n-gram 打分。
- **毫秒级增量同步**：比对文件 `mtime` 和 `size`，未变动文件 0ms 启动，变更文件增量更新。

## 7. Storage 架构与 SQLite 本地持久化

- **默认实现 `SQLiteStorage`**：
  - 基于 Node.js 原生 `node:sqlite`（`DatabaseSync`），零外部依赖。
  - 默认存储于 `./data/ai-session.db`。
  - 开启 WAL 并发模式与忙超时（`PRAGMA busy_timeout = 5000`）。
  - `SQLiteStorage` 仅管理 `ai_sessions`（轻量会话信封，含独立 `version` 列）、`ai_session_messages`（追加式行级消息表，级联 FK）与 `ai_schema_migrations`（`session_storage` v3）。
  - `SQLiteKnowledgeStore` 独立管理双池表：`ai_kb_sources`/`ai_kb_docs`/`ai_kb_chunks`/`ai_kb_fts` 与 `ai_tag_kb_sources`/`ai_tag_kb_docs`/`ai_tag_kb_doc_tags`/`ai_tag_kb_chunks`/`ai_tag_kb_chunk_tags`/`ai_tag_kb_fts`（External Content FTS5 + 触发器，`knowledge_storage` v2）。
- **可替换性**：保留 `MemoryStorage` 用于纯内存单元测试，亦支持用户通过 `IStorage` 接口接入 Redis、PostgreSQL 等外部数据库。

## 8. Provider 架构与弹性重试

Provider 实现统一接口，负责协议转换，不感知 Session 与 Storage。
- **弹性重试（`fetchWithRetry`）**：针对 429 限流或 503 服务超载自动执行最多 2 次指数退避重试，提升复杂多轮会话稳定性。
- **OpenAI Compatible Provider**：支持标准 OpenAI、NVIDIA NIM、OpenRouter、DeepSeek、vLLM、LiteLLM 等。
- **Anthropic & Gemini Provider**：处理对应官方协议格式。

## 9. Context 与 Compact

History 记录完整事实，Context 是发给模型的临时视图。在多轮对话超出预算时自动摘要压缩旧对话，保留最近轮次（`keepRecentMessages`），实现单 Session 永久持续对话不爆 Token。

## 10. 包与公共 API

公共入口 `ai-session`（`src/index.ts`）统一导出：
- 客户端与核心：`AIClient`, `Session`, `SessionStream`
- 存储与缓存：`SQLiteStorage` (默认), `MemoryStorage`, `CachedStorage`, `RedisStorage`, `D1Storage`, `D1MemoryStorage`, `PostgresStorage`, `SQLiteMemoryStorage`, `InMemoryMemoryStorage`, `IStorage`, `IMemoryStorage`
- 持久记忆：`MemoryManager`, `MemoryRetriever`, `MemoryStreamFilter`, `InlineMemoryExtractor`, `AsyncMemoryExtractor`, `nodeMemoryFsMirrorAdapter`, `tag-utils`
- 响应缓存：`ResponseCache`, `CachedProvider`
- 知识库：`KnowledgeService`, `InMemoryKnowledgeStore`, `SQLiteKnowledgeStore`, `IKnowledgeStore`, `nodeKnowledgeFsAdapter`, `query-utils`, `chunkMarkdown`, `extractMarkdownTOC`, `extractCodeSkeleton`
- 提供商与负载均衡：`OpenAICompatibleProvider`, `AnthropicProvider`, `GeminiProvider`, `LoadBalancedProvider`, `normalizeEndpointTargets`
- 错误类型：`AISessionError`, `StorageError`, `ConflictError`, `SessionNotFoundError`, `ProviderError`, `RateLimitError`, `AuthenticationError`, `InvalidRequestError`, `CompactError`

运行时无关纯核心入口 `ai-session/core`（`src/core.ts`）零 Node 内置依赖，直接导出 `Session`、`SessionStream`、`MemoryManager`、`KnowledgeService`、`InMemoryKnowledgeStore`、`MemoryStorage`、`CachedStorage`、`RedisStorage`、`D1Storage`、`D1MemoryStorage`、`PostgresStorage`、`LoadBalancedProvider`、`ContextManager`、`ResponseCache`、`fromMcpClient` 等模块。完整清单见 [AI_REFERENCE.md](AI_REFERENCE.md)。

## 11. 全链路性能与高并发优化架构

1. **计算层 (Compute Layer - Zero Allocation)**：
   - `defaultTokenEstimator` 采用单趟 `charCodeAt` 线性扫描，彻底消灭正则匹配与字符串替换产生的海量临时数组与字符串垃圾，吞吐提升 300% 且 0 字节 GC 压力。
   - `extractCodeSkeleton` 采用无正则花括号深度计数器，避免逐行正则切分。
2. **存储层 (Storage Layer - High Throughput)**：
   - **预编译语句复用**：`SQLiteStorage` 维护内部 Prepared Statement 缓存 Map，一次编译、全生命周期复用。
   - **显式批量事务**：知识库分块写入使用 `BEGIN IMMEDIATE` 事务包装，批量入库效率提升 160 倍以上。
   - **生产级 SQLite Pragma**：启用 WAL、`PRAGMA synchronous = NORMAL`、64MB 页面缓存与内存排序表。
3. **网络与调度层 (Network & Routing Layer - Zero-Delay Failover)**：
   - 将子 Provider 重试与 `LoadBalancedProvider` 多节点调度解耦。集群模式下子 Provider 禁用长延迟 sleep，429/5xx 触发后毫秒级直切备用镜像或 Relay，保障低 P99 尾部延迟。
4. **会话与缓存层 (Session & Context Layer - Immutable Caching)**：
   - `ContextManager` 使用 `WeakMap` 缓存不可变历史消息的 Token 数量，避免多轮对话 $O(N^2)$ 计算退化。
   - `KnowledgeService` 将目录同步、检索与 `createTool()` 统一收口，按 `kbId` / `(scope, tag)` 严格白名单查询，无全表扫描。
   - `CachedProvider` 在请求前后复用生成的哈希 Key，消除二次 SHA-256 签名开销。
   - `iterateSSEEvents` 采用基于 `indexOf('\n')` 的行游标切分，降低高频流式包的正则拆分开销。

---

## 12. 持久记忆系统架构（已实现并验证，TASK-015 ~ TASK-022）

> 详细决策依据见 [PERSISTENT_MEMORY_PLAN.md](PERSISTENT_MEMORY_PLAN.md) 与 ADR-013 / ADR-014。

### 12.1 目标模块与数据流

```text
Session (memory flag: true | string[] | SessionMemoryOptions)
    │
    ├── [读路径] MemoryRetriever
    │       ├── 短句/指代追问扩展
    │       ├── Scoped Tag 过滤 (readTags, status='active', 可选 lookbackDays)
    │       ├── 通道 A: ai_memory_keywords 倒排 (精确/前缀 + 中文2字词 + IDF 降权)
    │       ├── 通道 B: ai_memories_fts BM25 (ORDER BY bm25(), 无 FTS5 时自动降级)
    │       ├── 通道 C: 可选 vectorSearch 插件槽位
    │       └── RRF(k=60) → 分级 Ebbinghaus 衰减 → minScore / topK / maxTopK / maxMemoryTokens
    │                 │
    │                 ▼
    │       <retrieved_memory_context> 临时容器 (默认 ephemeral-context，不落历史，保护 Prefix Cache)
    │
    ├── [生成与过滤] Provider (静态提取指令在 System 尾段，inline 模式强制 noCache: true)
    │       └── MemoryStreamFilter / stripMemoryBlock (剥离 <<<AI_MEMORY>>>...<<<END_AI_MEMORY>>>)
    │                 ├── 干净回复 → 客户端 / sessionData.messages
    │                 └── 隐藏 JSON → MemoryExtractor (OWASP 写校验 + Fail-Open)
    │                                       │
    └── [写与维护] MemoryManager (串行队列 + flush/close 排空)
            ├── 权限门禁 (allowSharedWrite 默认 false; 跨 scope 独立 memory_id)
            ├── 幂等 + L1 去重 (content_hash / Jaccard) + L2 可选 supersede 演进链
            ├── 容量修剪 (maxEntriesPerTag) + 单 (scope, tag) 分区 consolidate()
            └── IMemoryStorage (SQLiteMemoryStorage 共享 node:sqlite / InMemory / 未来 D1)
```

### 12.2 SQLite 表族（与 `ai_kb_*` / `ai_tag_kb_*` 物理隔离）
- `ai_memories`：主记录（`scope`、`summary`、`kind`、`importance`、`pinned`、`status`、`supersedes_id`、`content_hash`、`source_msg_id`、`hit_count`、`last_accessed_at`）
- `ai_memory_tags`：多 Tag 多对多关联表（按 `(memory_id, scope, tag)` 主键）
- `ai_memory_keywords`：归一化关键词倒排索引表（解决中文 2 字词与 ID/错误码盲区）
- `ai_memories_fts`：FTS5 虚表（`bm25()` 排序；运行前探测可用性）
- `ai_memory_events`：维护与演进审计日志表（`add | merge | supersede | prune | archive | delete | consolidate`）

---

## 13. 公共外部知识缓存池（`ai_ext_cache_*` / `client.knowledge.cache`，TASK-028 ~ TASK-031）

与 `ai_kb_*`、`ai_tag_kb_*`、`ai_memories_*` **物理隔离**的第 4 个公共池，统一承载：
1. **显式 Opt-in 的 Tool / MCP 调用结果**（`ToolSpec.knowledgeCache`、`McpAdapterOptions.knowledgeCache` 支持 `{ default, perTool }`）：
   - 按 `(sourceName, stableStringify(args))` 计算确定性 `cache_key`；
   - **Fresh 期**执行前直接 0ms 返回缓存结果跳过远程调用；**Stale 期**或未命中真实执行并刷新覆盖；
   - 默认同步写入 FTS5（`indexForRag: true`），支持跨问法 pre-put RAG 复用。
2. **模型自带 `web_search` 触发后的 inline 结构化提取**：
   - 复用 `MemoryStreamFilter` 状态机零泄漏剥离 `<<<AI_WEB_CACHE>>>...<<<END_AI_WEB_CACHE>>>`（不推流、不落历史）；
   - 四重护栏：真搜索校验（需存在 `searchEvents` / `citations`）、URL 白名单交集、`isPublic !== false`、实时关键词拦截；
   - 按 `normalized_query`、`topic` 或高重合归一化 `sources` URL（Jaccard `>= 0.5`）自动覆盖合并并保留别名。

**默认 TTL 档位（`DEFAULT_EXTERNAL_CACHE_TTL_MS`）**：`realtime` 不入库；`short`（软 1 天 / 硬 7 天）；`medium`（软 14 天 / 硬 90 天）；`evergreen`（软 180 天 / 硬 365 天）。
**保守模式 Pre-put RAG**：`SessionOptions.webCache` 命中后注入临时 `<retrieved_external_cache>`（不落历史），保留 `web_search` 与业务 Tool，并标明 `fresh | stale`、抓取时间与来源 URL。另提供独立 `client.knowledge.cache.createTool()`（默认 `query_external_cache`）。
