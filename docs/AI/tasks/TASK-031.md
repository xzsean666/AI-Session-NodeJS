# TASK-031: 测试、文档同步与全量验证

## 状态

DONE

## 依赖

TASK-030

## 目标

新增公共外部知识缓存池专项测试（SQLite / InMemory / FTS5 / 软硬 TTL / 覆盖合并 / Tool & MCP 拦截 / Inline 零泄漏提取与 URL 核验 / 保守模式 Pre-put RAG / `ai-session/core` 纯净性），同步强制 AI 文档并完成全量验证。

## 允许修改范围

- `test/storage/external-cache-store.test.ts`
- `test/knowledge/external-cache-integration.test.ts`
- `docs/AI/SKILL.md`
- `docs/AI/AI_REFERENCE.md`
- `docs/AI/ARCHITECTURE.md`
- `docs/AI/TASK_INDEX.md`
- `docs/AI/SESSION_STATE.md`
- `README.md`
- `README.zh-CN.md`

## 交付要求

1. 完整覆盖存储、提取、Tool/MCP 精确缓存与 Stale 刷新、Pre-put RAG、物理隔离与边界安全用例。
2. 同步所有强制文档并通过 `test/docs-consistency.test.ts`。
3. 通过 `pnpm run typecheck && pnpm run build && pnpm run lint && pnpm test`。

## 验收标准

- typecheck、build、lint、test 全部通过，且 `dist/core.mjs` / `dist/core.js` 无 `node:` 导入。
