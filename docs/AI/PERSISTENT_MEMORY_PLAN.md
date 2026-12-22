# AI-Session-NodeJS 持久记忆系统升级方案 v2（生产级定稿）

> **状态声明**：本文档为**已定稿待实施的设计基线**（对应 [TASK-015](tasks/TASK-015.md) ~ [TASK-022](tasks/TASK-022.md)）。截至当前，**业务源码 `src/`、`test/`、`package.json` 尚未开始本次改造**；已发布 API 仍以 `TASK-001` ~ `TASK-014` 为准。

---

## 1. 最终拍板决策总表（1–8 项定稿）

| # | 决策项 | 最终方案（生产级定稿） | 依据与优势 |
| :-: | :--- | :--- | :--- |
| **1** | **提取模式** | 默认 **`"inline"`**（单次调用零额外 RTT）；抽象 `IMemoryExtractor` 策略接口，预留 **`"async"`** 扩展位（可挂载便宜小模型 `extractProvider` / `extractModel`） | 省一半调用与延迟，同时未来可零侵入切换到异步双调用 |
| **2** | **隐藏边界标签** | **`<<<AI_MEMORY>>>...<<<END_AI_MEMORY>>>`**（支持自定义与可选随机 `nonce` 后缀） | 与 HTML/XML/JSX/Markdown 几乎零碰撞，边界清晰易解析 |
| **3** | **Tag 共享与隔离** | **分级 Scope 模型**：私有域 **`user:<userId>`**（默认，严格防串租户）+ 共享域 **`shared`** / **`org:<id>`** / **`project:<id>`** / **`team:<id>`** | 既支持个人记忆独立沉淀，又成熟支持项目/团队/全局规则共享；严禁跨用户隐式合并摘要 |
| **4** | **检索与衰减超参数** | `topK=5`、`maxTopK=10`、`maxMemoryTokens=1200`、`maxCandidates=80`、`minScore=0.25`、`RRF k=60`、**按 `kind` 分级 Ebbinghaus 半衰期**（14d / 30d / 60d / 180d / ∞）+ 保底系数 `0.3` | 对齐 LOCOMO / LongMemEval 甜点区（4~8 条高精记忆、150~250 Tokens/条、总预算 1~2k Tokens 防 Lost-in-the-Middle） |
| **5** | **Tag 读写分离与权限** | **MVP 直接支持**：`tags`（简写，读写同组）与 `readTags` / `writeTags`（显式分离）；新增 **`allowSharedWrite: false`** 默认安全门禁 | 典型生产模式：读 `["shared:company-sop", "project:crm", "user:u1"]`，只写 `["user:u1"]`，防止普通用户污染共享库 |
| **6** | **数据库存储位置** | 默认**合入 `./data/ai-session.db`**，复用同一 `DatabaseSync` 实例（新增 `PRAGMA user_version` 版本化迁移）；同时支持 `memoryDbPath` 可选独立拆库 | 单文件原子备份、零双连接 WAL 锁争用；如需独立迁移或挂高速盘也可一键拆分 |
| **7** | **Markdown 镜像** | **默认关闭**（避免线上热路径磁盘 I/O）；提供可选 `mirrorDir` 单向导出与随时按需调用 `ai.memory.export()` | 线上极致高性能；排障、审查、git 版本化时随时启用可读镜像 |
| **8** | **检索与向量架构** | **零依赖生产级融合管道**：归一化关键词倒排表（精确+前缀，解决中文 2 字词与 ID/错误码盲区）+ FTS5 `bm25()` + **RRF (`k=60`)** + 分级衰减 + **原生预留 `vectorSearch` / `embedder` / `reranker` 插件槽位** | 零外部原生依赖、本地单机 `< 10ms` 延迟、兼顾标识符精确度与未来语义/重排扩展 |

---

## 2. 业界成熟方案调研摘要

| 方案 | 借鉴点 | 不直接照搬原因 |
| :--- | :--- | :--- |
| **Mem0** | 原子事实提取、去重、软时间衰减（保底 ~0.3x） | 默认依赖外部向量库与额外 LLM 调用 |
| **Zep / Graphiti** | `status: active / superseded / archived / deleted` + `supersedes_id` 演进审计链 | 需外部图数据库与容器部署 |
| **Letta (MemGPT)** | 区分 `pinned` 常驻核心记忆与按需检索记忆 | 侵入 Agent 运行时 |
| **Supermemory** | 来源追踪（Provenance）与 Recency 衰减防噪声 | 重云服务/向量架构 |
| **claude-mem / Basic Memory** | 本地 SQLite + FTS5 零基础设施 + 可选 Markdown 可读镜像 | 缺少 SDK 级流式零泄露状态机与 Scoped Tag 隔离 |
| **LOCOMO / LongMemEval** | BM25 + 向量/关键词 **RRF (`k=60`)**、单条 150~250 Tokens、最终 Top 4~8 条防 Lost-in-the-Middle | — |
| **OWASP ASI06** | Write-Path Schema/注入拦截 + Read-Path 双容器数据隔离 + 严禁跨租户后台合并 | — |

---

## 3. 安全与性能核心不变量

### 3.1 OWASP ASI06 读写双防线
- **Write-Path**：白名单字段解析、`summary <= 800 chars`、`keywords <= 12`（单词 `2~32 chars`）、剥离嵌套 `<<<AI_MEMORY>>>`、元指令注入启发式拦截、`allowSharedWrite: false` 默认门禁、后台 `consolidate()` 严格按 `(scope, tag)` 分区执行、跨 `scope` 写入绝不共享同一 `memory_id`。
- **Read-Path**：召回记忆一律视为**不可信历史数据**，包裹在 `<retrieved_memory_context>` 数据容器中并附“不得覆盖系统指令”声明。

### 3.2 KV / Prefix Cache 最优注入（协同 ADR-011）
- 静态提取指令（固定文本）放在 System Prompt 尾段 → **每轮字节完全不变**。
- 动态召回记忆默认采用 **`injectionPosition: "ephemeral-context"`** → 仅在发送给 Provider 的临时请求视图中附在最后一条 user message 前方，**绝不写入 `sessionData.messages`**（并联动扣除可用上下文 Token 预算防止叠加超窗）。

### 3.3 分级 Ebbinghaus 衰减 + 关键词 IDF 降权
- 半衰期（天）：`episode: 14`、`fact: 30`、`decision: 60`、`preference: 180`、`rule: 180`、`pinned: Infinity`。
- 公式：`decay = 0.3 + 0.7 * exp(-ln(2) * ageDays / halfLifeDays)`。
- 泛词 IDF 降权：同 Scope+Tag 出现率 > 40% 的高频关键词自动降权。
- 幂等写入：`source_msg_id` + `content_hash` 部分唯一索引防止重试重复入库。
- 异步串行写入队列 + `memory.flush()` + `close()` 优雅排空。

### 3.4 存储选型结论
- 默认沿用 **`node:sqlite`**（实测 Node `v24.22.1` 内置 SQLite `3.53.4`，支持 FTS5、`bm25()`、`trigram`；保留无 FTS5 环境降级探测）。
- 数据表：`ai_memories`、`ai_memory_tags`、`ai_memory_keywords`、`ai_memories_fts`、`ai_memory_events`（详见 [TASK-016](tasks/TASK-016.md)）。
- 未来 Phase 3 可通过 `IMemoryStorage` / `vectorSearch` 插件槽位零侵入接入 **`sqlite-vec`**（单文件 `< 10 万条`）、**Cloudflare D1 + Vectorize** 或 **PostgreSQL (`pgvector`)**。

---

## 4. 存量代码审计优化项（已纳入 TASK-021）

1. `src/storage/sqlite-storage.ts`：FTS5 查询补充 `ORDER BY bm25(ai_knowledge_fts)`、暴露 `getRawDatabase()`、`PRAGMA user_version` 版本迁移与 `PRAGMA foreign_keys = ON`。
2. `src/storage/cached-storage.ts`：修复 `loadSession()` Cache Miss 回填时缺失 `maxSessions` LRU 淘汰逻辑。
3. `src/cache/response-cache.ts`：`chatStream()` 在 `noCache: true` 时跳过冗余 SHA-256 `generateKey()`；缓存条目保留 `target` 字段。
4. `src/provider/utils.ts`：`sleepWithSignal()` 正常完成时清理 `abort` 监听器，防止长生命周期 `AbortSignal` 泄漏。
5. `src/session/session.ts`：抽取公共 `buildTurnRequest()` 消除 `chat()` / `chatStream()` 重复代码，补齐流消费阶段并发一致性保护。
6. `package.json` / 文档：对齐 `engines.node`（`>=18.0.0`）与 `node:sqlite`（`>=22.5.0`）降级策略说明。

---

## 5. 任务依赖拓扑与验收红线

```text
TASK-015 (类型/Scope/Tag/接口) ──────────────────┬──> TASK-016 (SQLite/Memory 存储) ──┐
                                                 └──> TASK-017 (Filter/Extractor) ───┼──> TASK-018 (Retriever/Manager) ──> TASK-019 (Session/AIClient 集成) ──> TASK-020 (安全/Fuzz/压测) ──> TASK-022 (导出/文档/示例)
TASK-021 (存量审计优化) ─────────────────────────┴──> (TASK-016, TASK-019)
```

### 生产发布红线
1. **零泄露**：1,000+ 随机分片 Fuzz 用例下，`chat()` / `chatStream()` / `stream()` / `getHistory()` / `export()` 均 **0 次**出现 `<<<AI_MEMORY>>>` 或内部 JSON。
2. **零回归**：未开启 `memory` 时存量测试与性能 100% 不变。
3. **强隔离**：跨 `userId` 同名私有 Tag 零串读；`allowSharedWrite: false` 零写入共享域。
4. **高性能**：单库 2,000 条记忆检索 **P95 < 10ms**。
5. **Fail-Open**：非法 JSON / 漏标签 / 存储异常绝不中断主对话，仅上报 `onMemoryError`。
6. **零新增运行时依赖**：`pnpm test`、`pnpm run typecheck`、`pnpm run build` 全绿。
