# TASK-021: 存量代码审计优化专项

## 状态
- 状态：DONE
- 负责人：待定
- 依赖：无

## 目标
修复在持久记忆架构审计过程中发现的 6 项真实存量缺陷与性能/维护性隐患，为 TASK-016 / TASK-019 打好稳定地基，并提升整个 SDK 的生产健壮性。

## 优化清单（均已定位到具体文件）
1. **`src/storage/sqlite-storage.ts`**：
   - `searchChunks()` 的 FTS5 查询补齐 **`ORDER BY bm25(ai_knowledge_fts)`** 相关性排序（当前无 ORDER BY，结果顺序不稳定），并清洗 FTS5 保留操作符防语法错误。
   - 暴露 **`getRawDatabase()`**（供 `SQLiteMemoryStorage` 安全共享单连接，避免双句柄 WAL 锁争用）。
   - 增加轻量 **`PRAGMA user_version`** 版本化迁移辅助，并开启 `PRAGMA foreign_keys = ON`。
   - 补充 `getKnowledgeStats()` 等便于健康检查的小方法（如非必要可保持最小化改动）。
2. **`src/storage/cached-storage.ts`**：
   - 修复 `loadSession()` Cache Miss 回填时缺少 `maxSessions` LRU 淘汰判断的潜在内存泄漏缺陷（抽取 `setCacheEntry()` 复用）。
3. **`src/cache/response-cache.ts`**：
   - `CachedProvider.chatStream()` 中将 `generateKey()` 移入 `if (!noCache)` 分支，消除 `noCache: true` 场景下的冗余 SHA-256 计算。
   - `ResponseCache.get()` / `set()` 保留 `target` 字段，避免缓存命中后丢失 `target` 端点回显信息。
4. **`src/provider/utils.ts`**：
   - `sleepWithSignal()` 在正常超时 `resolve()` 时显式 `removeEventListener("abort", onAbort)`，避免复用长生命周期 `AbortSignal` 时的监听器泄漏。
5. **`src/session/session.ts`**：
   - 抽取公共私有方法 `buildTurnRequest()`，消除 `chat()` 与 `chatStream()` 重复的 `knowledgeManager` / `contextBuilder` / `summary` 组装逻辑。
   - 为 `chatStream()` 的历史落盘阶段补齐并发一致性保护（避免并发重叠调用交错篡改 `sessionData.messages`）。
6. **`package.json` / 运行时兼容说明**：
   - 审视并对齐 `engines.node` 与文档对 `node:sqlite`（Node >= 22.5）与旧环境 `MemoryStorage` 降级的说明（保持向后兼容，不随意破坏旧用户安装）。

## 涉及修改文件
- `src/storage/sqlite-storage.ts`
- `src/storage/cached-storage.ts`
- `src/cache/response-cache.ts`
- `src/provider/utils.ts`
- `src/session/session.ts`
- 对应补充回归测试（`test/storage/sqlite-storage.test.ts`, `test/storage/cached-storage.test.ts`, `test/cache/response-cache.test.ts` 等）

## 验收标准
- 6 项优化全部有对应回归测试覆盖。
- 现有全部测试套件、`pnpm run typecheck`、`pnpm run build` 100% 通过。
- 保持 100% API 向后兼容，零新增运行时依赖。
