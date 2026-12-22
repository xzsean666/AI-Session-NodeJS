# TASK-022: 公共导出、示例、文档、ADR-013/014 与 Phase 3 扩展指南

## 状态
- 状态：DONE
- 负责人：待定
- 依赖：TASK-020

## 目标
完成持久记忆系统的公共 API 导出、实战示例、架构文档、决策记录（ADR）以及面向 Phase 3（`sqlite-vec` 向量混合检索、Cloudflare D1 `D1MemoryStorage`、异步副调用提取器）的扩展指南，达到可发布生产标准。

## 改动清单
1. **公共入口 (`src/index.ts`)**：
   - 导出全部记忆模块：`MemoryManager`, `MemoryRetriever`, `MemoryStreamFilter`, `stripMemoryBlock`, `InlineMemoryExtractor`, `AsyncMemoryExtractor`, `SQLiteMemoryStorage`, `InMemoryMemoryStorage`, `parseScopedTag`, `resolveSessionTags`, `normalizeKeywords` 及全部 TypeScript 类型。
2. **示例 (`examples/persistent-memory.ts`)**：
   - 演示 Flag 一键开启、多 Tag 传入、读写分离（`shared:company-sop` + `user:u1`）、流式零泄露输出、跨 Session 继承、关键词触发有界召回、`ai.memory.stats()` / `export()` / `consolidate()`。
3. **文档与 ADR 更新**：
   - `README.md`：新增「持久记忆系统 (Persistent Memory & Scoped Tags)」完整说明与性能/安全亮点。
   - `docs/AI/ARCHITECTURE.md`：更新分层架构图、记忆读写数据流、表结构与双容器安全模型。
   - `docs/AI/DECISIONS.md`：将已预置的 **ADR-013** 与 **ADR-014** 状态由“待实施”更新为“Accepted（已实现并验证）”，并按最终代码细节校对。
   - `docs/cloudflare-workers.md`：补充 `D1MemoryStorage` 迁移 SQL、实现模板及结合 `Vectorize` 挂载 `vectorSearch` 插件槽位指南。
   - `docs/AI/SESSION_STATE.md` 与 `docs/AI/TASK_INDEX.md`：更新完成状态与验证结果。

## 验收标准
- `pnpm run build` 生成完整 ESM / CJS / `.d.ts`，导入校验无缺失导出。
- 示例代码通过 `tsc --noEmit` 检查。
- `pnpm test`、`pnpm run typecheck`、`pnpm run build` 全绿。
- 零新增运行时依赖。
