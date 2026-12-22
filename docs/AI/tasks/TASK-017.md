# TASK-017: MemoryStreamFilter 流式零泄露状态机与 MemoryExtractor 提取器

## 状态
- 状态：DONE
- 负责人：待定
- 依赖：TASK-015

## 目标
实现客户端零泄露的核心防线 **`MemoryStreamFilter`**，以及符合 OWASP ASI06 写路径校验标准的 **`MemoryExtractor`**（默认 `"inline"` 模式 + 可插拔 `"async"` 副调用扩展槽位）。

## 1. `MemoryStreamFilter` 流式剥离状态机（核心安全模块）
- 边界标签默认 `<<<AI_MEMORY>>>` / `<<<END_AI_MEMORY>>>`（支持自定义及 nonce 后缀）。
- 状态定义：`NORMAL` → `MAYBE_START`（尾部前缀匹配 holdback）→ `CAPTURING`（吞入记忆缓冲，绝不 yield）→ `DONE_CAPTURED`（吞掉标签后紧随的冗余换行）。
- 边界与极端用例防护：
  1. **任意分片跨 chunk**：单字节逐字符切片输入也 0 泄露（`"<"`, `"<<"`, `"<AI"`, `"_MEM"`, ...）。
  2. **假前缀回吐**：正文中出现 `<<<other` 或 `<<<AI_TEST` 时，一旦失配立即原样吐出缓冲内容，不丢正文。
  3. **Markdown 代码围栏保护**：跟踪 ```` ``` ```` / `~~~` 围栏状态；代码块内出现示例标签视为普通文本透传（仅围栏外且接近末尾的标签触发捕获）。
  4. **未闭合标签 / Stream EOF / Abort**：`finish()` 时若仍停留在 `CAPTURING` 且未闭合，绝不向客户端泄露半截 JSON，且标记为 `truncated: true` 拒写入库；若停留在 `MAYBE_START`（普通文本尾部的 `<`），安全 flush 给客户端。
  5. **多个标签块**：默认取最后一个完整合规记忆块，前面异常孤立标签不泄露。
  6. **reasoning 分离**：仅对 `chunk.delta` 过滤，不干扰 DeepSeek-R1 等模型的 `chunk.reasoning` 流。
- 同时提供非流式 helper：`stripMemoryBlock(fullText, options)`（复用同一状态机，确保流式/非流式行为 100% 一致）。

## 2. `MemoryExtractor` 提取指令与安全解析
- **默认 `"inline"` 模式**：
  - `buildExtractionInstruction(options)` 生成**固定静态文本**（放在 System 尾段，最大化命中 ADR-011 Prefix Cache），支持：
    - `customExtractRules`：追加领域关注点（如“优先记录用户的技术栈、预算、约束与已确认决策”）。
    - `extractPrompt`：完全覆盖默认提取提示词。
  - 输出契约 JSON（允许 `skip: true` 主动跳过寒暄轮次）：
    ```json
    {
      "skip": false,
      "summary": "60~220 Tokens 内的自包含客观陈述",
      "keywords": ["关键词1", "关键词2"],
      "kind": "fact|preference|decision|rule|episode",
      "importance": 0.0,
      "supersedesHint": "可选：被新信息替代的旧主题"
    }
    ```
  - **容错解析（Fail-Open）**：剥离可能出现的 ```json 围栏、容错修复尾随逗号；解析失败绝不抛错中断主对话，仅返回 `{ ok: false, reason }` 并上报 `onMemoryError`。
- **OWASP ASI06 Write-Path 安全校验**：
  - Schema 白名单过滤未知字段；
  - `summary` 长度截断上限（默认 800 chars）及嵌套边界符剥离；
  - 元指令注入启发式检测（如 `ignore previous instructions`、`system prompt`、`忽略以上指令` 等）；命中时拦截入库并上报 `onMemoryError`（可配置策略：`reject` 默认 | `warn`）；
  - 关键词经 `normalizeKeywords()` 清洗；
  - 过滤低价值轮次：`skip: true`、`userText.length < minUserMessageLength`、`importance < minImportanceToStore`。
- **预留 `"async"` 扩展模式**：
  - 定义 `InlineMemoryExtractor`（默认）和 `AsyncMemoryExtractor` 骨架/基础实现（使用可选的 `extractProvider` / `extractModel` 独立调用，带 `maxRetries: 1` 与超时保护，不阻塞主回复）。

## 涉及新增文件
- `src/memory/memory-stream-filter.ts`
- `src/memory/memory-extractor.ts`
- `test/memory/memory-stream-filter.test.ts`（含 1,000 次随机 chunk 分片 Fuzz 测试）
- `test/memory/memory-extractor.test.ts`

## 验收标准
- 1,000+ 随机分片 Fuzz 用例下 `<<<AI_MEMORY>>>` / JSON 内容 **0 次泄露**，普通正文 100% 字节无损还原。
- 代码围栏示例标签、假前缀、未闭合 EOF、非法 JSON、提示注入载荷均按预期处理。
- `inline` 与 `async` 接口契约完整通过类型检查与单元测试。
