# TASK-027: 更新测试、示例与全量 AI 文档并完成验证

## 状态

DONE

## 依赖

TASK-026

## 目标

迁移并新增双池知识库、多租户 Tag 权限隔离、`createTool()` 越权拦截、`buildExternalContext()` 与 `SessionOptions.knowledge` 完整测试，同步更新示例与强制文档清单，并通过全量验证。

## 允许修改范围

- `test/**`
- `examples/**`
- `docs/AI/SKILL.md`
- `docs/AI/AI_REFERENCE.md`
- `docs/AI/ARCHITECTURE.md`
- `docs/AI/TASK_INDEX.md`
- `docs/AI/SESSION_STATE.md`
- `docs/cloudflare-workers.md`
- `README.md`
- `README.zh-CN.md`
- `CHANGELOG.md`（若存在）

## 交付要求

1. 迁移旧知识库测试到新 API，并新增专项测试覆盖：
   - `ai_kb_*` 与 `ai_tag_kb_*` 物理隔离（含删除/搜索/统计互不影响）
   - Scoped Tag 读写隔离与 `allowSharedWrite: false` 默认门禁
   - `CachedStorage` 包装下的 `AIClient.knowledge` 持久化不退化
   - `createTool()` 白名单约束与越权参数拦截
   - `client.buildExternalContext()` 联合编排知识库与记忆
   - `Session` 启用 Tag 知识库时防 `ResponseCache` 跨用户污染
   - `InMemoryKnowledgeStore` 与 `ai-session/core` 纯净性校验
2. 同步更新示例与所有强制 AI 文档，确保 `test/docs-consistency.test.ts` 通过。
3. 执行并验证：`pnpm run typecheck && pnpm run build && pnpm run lint && pnpm test`。

## 验收标准

- typecheck、build、lint、test 全部通过。
- `dist/core.mjs` / `dist/core.js` 无 `node:` 导入。
- `docs/AI/SESSION_STATE.md` 与 `docs/AI/TASK_INDEX.md` 状态同步为最新。
