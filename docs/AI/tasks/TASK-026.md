# TASK-026: 集成 `AIClient`、`Session`、观测钩子与公共导出

## 状态

DONE

## 依赖

TASK-025

## 目标

将 `KnowledgeService` 正式挂载为 `AIClient.knowledge`，消除 `Session` 的 `system: string | KnowledgeConfig` 混合重载与 `registerKnowledgeFactory` hack，提供通用 `client.buildExternalContext()`，并补齐缓存隔离与观测钩子。

## 允许修改范围

- `src/types/session.ts`
- `src/types/telemetry.ts`
- `src/client/ai-client.ts`
- `src/session/session.ts`
- `src/session/session-turn.ts`
- `src/index.ts`
- `src/core.ts`

## 交付要求

1. `SessionOptions.system` 收敛为纯 `string`；新增 `SessionOptions.knowledge?: SessionKnowledgeOptions`（与 `memory` 对称）。
2. 移除 `Session.registerKnowledgeFactory`、`KnowledgeFactory`、`session.getKnowledgeManager()`、`session.syncKnowledge()`。
3. `AIClient` 新增：
   - `get knowledge(): KnowledgeService`（懒加载，自动解包 `CachedStorage` 获取底层 `SQLiteStorage` 连接，支持 `knowledgeDbPath` 与自定义 `store`）
   - `buildExternalContext(options)`：通用上下文拼装入口（可同时按预算取齐知识库 + 长期记忆，供任何外部对话/实时/Agent 链路复用，无任何特定模型名硬编码）
   - `close()` / `closeAsync()` 统一关闭知识库 watcher 与存储连接
   - `getHealth()` 返回 `knowledge` 双池统计（移除旧 `storage.indexedFiles`/`chunks` 字段）
4. `AIClientHooks` 新增可选 `onKnowledgeSearch` hook。
5. 当 `Session` 启用 `knowledge` 且含 `readTags` 时，向 provider 请求透传 `noCache: true` 防止 `ResponseCache` 跨租户串缓存。
6. 更新 `src/index.ts` 与 `src/core.ts` 公共导出。

## 验收标准

- `pnpm run typecheck` 通过（0 errors）。
- `ai-session/core` 构建产物零 `node:` 导入。
- 无特定厂商/模型名硬编码出现在 API、类型、注释或实现中。
