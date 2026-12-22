# TASK-019: Session 与 AIClient 深度集成（Flag 启动、KV Cache 友好注入与零泄露持久化）

## 状态
- 状态：DONE
- 负责人：待定
- 依赖：TASK-018, TASK-021

## 目标
将持久记忆能力无缝接入 `AIClient` 与 `Session` 全生命周期（`chat`、`chatStream`、`stream`、`loadSession`、`fork`、`export`、`close`），保证未开启时零开销，开启后客户端完全感知不到隐藏记忆块，且最大化命中 Prefix Cache（ADR-011）。

## 关键改动清单
1. **`src/types/session.ts`**：
   - `SessionOptions` 新增 `memory?: boolean | string[] | SessionMemoryOptions`。
   - `SessionData` 新增可选 `memoryConfig?: SessionMemorySnapshot`（仅持久化非敏感的配置如 tags/mode，用于 `loadSession()` 跨重启还原，类似 `pinnedTarget`）。
2. **`src/client/ai-client.ts`**：
   - `AIClientOptions` 新增 `memory?: boolean | MemoryConfig`。
   - 初始化 `MemoryManager`（默认共享 `SQLiteStorage.getRawDatabase()`；若 `memoryDbPath` 显式设置则独立建库；若无 `node:sqlite` 则平滑降级 `InMemoryMemoryStorage`）。
   - 暴露 `ai.memory` 与 `ai.flushMemory()`。
   - `loadSession()` 自动恢复已保存的 `memoryConfig`。
   - `close()` 自动等待 `memory.flush()` 后再关闭底层存储句柄。
3. **`src/session/session.ts`**：
   - 复用 TASK-021 抽取的 `buildTurnRequest()`：
     1. 检索 Top-N 记忆（严格按 `readTags` / `scope`）。
     2. **KV Cache 最优注入**：
        - 若 `injectionPosition === "ephemeral-context"`（**默认**）：静态提取指令固定放在 System 尾段（稳定可缓存）；动态 `<retrieved_memory_context>` **仅在发送给 Provider 的 `requestMessages` 拷贝里**插入最后一条 user message 前方，**绝不写入 `sessionData.messages`**（同时在估算可用上下文 Token 预算时扣除记忆块占用，避免叠加超窗）！
        - 若 `injectionPosition === "system-tail"`：依次拼在静态 System 与 Knowledge TOC 之后。
     3. 开启 `inline` 记忆提取时，请求透传 `customOptions: { noCache: true }` 防止 `ResponseCache` 错乱/跳过写入。
   - **`chat()` 非流式链路**：
     - 调 Provider 后立刻经 `stripMemoryBlock()` 剥离；
     - `sessionData.messages` 与返回值 `result.content` / `result.message.content` **仅含干净正文**；
     - 将提取结果交给 `memoryManager.ingest()`（异步串行入队，Fail-Open，不影响返回值）。
   - **`chatStream()` / `stream()` 流式链路**：
     - 将 `provider.chatStream()` 包装进 `MemoryStreamFilter`；
     - 仅向调用方 yield 过滤后的干净 `delta`；
     - 流正常结束时，持久化干净 `assistantMessage` 并调用 `memoryManager.ingest()`；
     - 流被 abort 或异常中断时，丢弃未闭合记忆块，不写入脏记忆。
     - 确保 `session.getHistory()`、`session.export()` 永远干净。
   - 提供便捷方法：`session.getMemoryManager()`、`session.remember(input)`（手动向当前会话 `writeTags` 沉淀一条规则/事实）、`session.recall(query, opts?)`（手动检索调试）。
   - `session.close()` 自动 `await` 或触发对应队列 flush（文档说明同步 `close()` 与异步 `flush()` 语义）。

## 涉及修改文件
- `src/types/session.ts`
- `src/client/ai-client.ts`
- `src/session/session.ts`
- 新增 `test/integration/persistent-memory-session.test.ts`

## 验收标准
- 关闭 `memory` 时行为与性能与升级前 100% 一致，所有存量测试无回归。
- 开启 `memory`（支持 `true` / `["tag1", "tag2"]` / 对象配置）后：
  - `chat()` 与 `chatStream()` / `stream()` 返回值及 `getHistory()` / `export()` 均不含 `<<<AI_MEMORY>>>`。
  - 跨 Session 传入同一 Tag 自动继承前序记忆；不同 Tag / 不同 `userId` 严格隔离。
  - `readTags` / `writeTags` 读写分离与 `allowSharedWrite: false` 端到端生效。
  - `ephemeral-context` 注入后，验证发给 Provider 的 `system` 前缀与历史消息前缀在连续多轮中保持不变，且 `sessionData.messages` 不含 `<retrieved_memory_context>`。
  - 重建 `AIClient` + `loadSession()` 后 SQLite 记忆与配置完整恢复。
