# TASK-030: 实现 ExternalCacheService、Tool/MCP 拦截、Pre-put RAG 与公共导出

## 状态

DONE

## 依赖

TASK-028, TASK-029

## 目标

实现 `ExternalCacheService` 并挂载到 `client.knowledge.cache`，打通 Tool / MCP 注册 `knowledgeCache` 精确命中拦截与 FTS5 入库、Session 保守模式 Pre-put RAG（`<retrieved_external_cache>`）以及独立 `createTool()`（默认 `query_external_cache`），同步更新 `src/index.ts` 与 `src/core.ts`。

## 允许修改范围

- `src/knowledge/external-cache-service.ts`
- `src/knowledge/knowledge-service.ts`
- `src/tools/mcp-adapter.ts`
- `src/tools/tool-registry.ts`
- `src/session/session-helpers.ts`
- `src/session/session-turn.ts`
- `src/session/session.ts`
- `src/session/session-streaming.ts`
- `src/client/ai-client.ts`
- `src/index.ts`
- `src/core.ts`

## 交付要求

1. `ToolSpec.knowledgeCache?: boolean | ToolKnowledgeCacheOptions` 严格 Opt-in；`McpAdapterOptions.knowledgeCache` 支持 boolean、统一配置或 `{ default, perTool }`。
2. Tool 执行拦截：Fresh 期直接 0ms 返回缓存；Stale / 未命中真实执行并刷新；报错/`isError`/`argumentsParseError`/`AbortError` 绝不入库；支持 `shouldCache`、`keyFn`、`maxResultChars`。
3. `SessionOptions.webCache`（或 `externalCache`）支持保守模式 Pre-put RAG：命中 Fresh/Stale 注入 `<retrieved_external_cache>` 临时容器（不落历史），保留 `web_search` 和业务 Tool。
4. `client.knowledge.cache.createTool()` 提供独立 `query_external_cache` 工具，不混入 `query_knowledge`。
5. `AIClient` 支持 `externalCache` / `knowledge.cache` 共享 `SQLiteStorage` 连接并在 `getHealth()` 与 `close()` 中正确管理。

## 验收标准

- 公共导出覆盖 `ai-session` 与 `ai-session/core`，且 `dist/core.*` 无 `node:*` 导入。
