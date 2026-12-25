# Task Index

任务状态只允许按 `TODO -> IN_PROGRESS -> REVIEW -> DONE` 变化；无法继续且缺少必要外部条件时使用 `BLOCKED`。

| Task | 目标 | 依赖 | 状态 |
| --- | --- | --- | --- |
| [TASK-001](tasks/TASK-001.md) | 建立 AI 项目文档基线 | 无 | DONE |
| [TASK-002](tasks/TASK-002.md) | 建立 Node.js/TypeScript 包骨架和公共入口 | TASK-001 | DONE |
| [TASK-003](tasks/TASK-003.md) | 定义统一领域类型和 Storage 接口 | TASK-002 | DONE |
| [TASK-004](tasks/TASK-004.md) | 实现 Memory Storage 及其测试 | TASK-003 | DONE |
| [TASK-005](tasks/TASK-005.md) | 定义 Provider 接口和统一请求/响应模型 | TASK-003 | DONE |
| [TASK-006](tasks/TASK-006.md) | 实现 OpenAI Compatible Provider | TASK-005 | DONE |
| [TASK-007](tasks/TASK-007.md) | 实现 Anthropic 和 Gemini Provider | TASK-005 | DONE |
| [TASK-008](tasks/TASK-008.md) | 实现 Session Manager 和完整 History 流程 | TASK-004, TASK-005 | DONE |
| [TASK-009](tasks/TASK-009.md) | 实现 Context Manager、Token 估算和 Compact | TASK-008 | DONE |
| [TASK-010](tasks/TASK-010.md) | 集成 Streaming、恢复流程和端到端验证 | TASK-006, TASK-007, TASK-009 | DONE |
| [TASK-011](tasks/TASK-011.md) | 完成 Git 安装、README、示例和发布前检查 | TASK-010 | DONE |
| [TASK-012](tasks/TASK-012.md) | 实现 SQLite 原生持久化存储 (SQLiteStorage) 与 FTS5 支持 | TASK-004, TASK-011 | DONE |
| [TASK-013](tasks/TASK-013.md) | 实现 Markdown/代码知识库、增量缓存与动态 RAG 检索 | TASK-012 | DONE |
| [TASK-014](tasks/TASK-014.md) | 实现多节点负载均衡下的 Session Pinning（会话亲和性与 API 端点锁定） | TASK-008, TASK-011 | DONE |
| [TASK-015](tasks/TASK-015.md) | 定义持久记忆核心类型体系、Scoped Tag 权限模型与 `IMemoryStorage` 接口 | 无 | DONE |
| [TASK-021](tasks/TASK-021.md) | 存量代码审计优化专项（SQLite BM25/连接复用、LRU 漏淘汰、Cache 短路、Abort 清理、上下文构建去重） | 无 | DONE |
| [TASK-016](tasks/TASK-016.md) | 实现 `SQLiteMemoryStorage`（双索引 + BM25 + 降级探测）与 `InMemoryMemoryStorage` | TASK-015, TASK-021 | DONE |
| [TASK-017](tasks/TASK-017.md) | 实现 `MemoryStreamFilter` 流式零泄露状态机与 `MemoryExtractor`（`inline` 默认 + `async` 槽位） | TASK-015 | DONE |
| [TASK-018](tasks/TASK-018.md) | 实现 `MemoryRetriever`（三路 RRF + IDF + 分级衰减 + 硬上限）与 `MemoryManager` 全生命周期维护 | TASK-016, TASK-017 | DONE |
| [TASK-019](tasks/TASK-019.md) | 集成 `Session` / `AIClient`（Flag 启动、KV Cache 友好注入、串行队列与零泄露持久化） | TASK-018, TASK-021 | DONE |
| [TASK-020](tasks/TASK-020.md) | 安全加固（OWASP ASI06）、1000+ Fuzz 测试、LOCOMO 风格回放与千级记忆性能基准验证 | TASK-019 | DONE |
| [TASK-022](tasks/TASK-022.md) | 完成公共导出、示例、README、`ARCHITECTURE.md`、ADR-013/014 与 Phase 3 扩展指南 | TASK-020 | DONE |
| [TASK-023](tasks/TASK-023.md) | 定义统一知识库领域类型、`IKnowledgeStore` 双池接口与 `InMemoryKnowledgeStore` | 无 | DONE |
| [TASK-024](tasks/TASK-024.md) | 实现 `SQLiteKnowledgeStore` 双池持久化并清理旧 `ai_knowledge_*` 遗留 | TASK-023 | DONE |
| [TASK-025](tasks/TASK-025.md) | 实现统一 `KnowledgeService`（`.kb` + `.tag` + `createTool`）并移除旧 `KnowledgeManager` | TASK-023, TASK-024 | DONE |
| [TASK-026](tasks/TASK-026.md) | 集成 `AIClient`、`Session`、观测钩子与公共导出 | TASK-025 | DONE |
| [TASK-027](tasks/TASK-027.md) | 更新测试、示例与全量 AI 文档并完成验证 | TASK-026 | DONE |
| [TASK-028](tasks/TASK-028.md) | 定义公共外部知识缓存类型与 InMemory / SQLite 存储 | TASK-027 | DONE |
| [TASK-029](tasks/TASK-029.md) | 补齐 web_search 事件解析与 Inline 零泄漏提取校验 | TASK-028 | DONE |
| [TASK-030](tasks/TASK-030.md) | 实现 ExternalCacheService、Tool/MCP 拦截、Pre-put RAG 与公共导出 | TASK-028, TASK-029 | DONE |
| [TASK-031](tasks/TASK-031.md) | 测试、文档同步与全量验证 | TASK-030 | DONE |

TASK-001 ~ TASK-031 已全部完成并通过测试验证；第五阶段（公共外部知识缓存池：Tool/MCP 结果缓存 + 模型自带 `web_search` 缓存）见 `TASK-028` ~ `TASK-031`。
