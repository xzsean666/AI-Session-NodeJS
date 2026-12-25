# TASK-029: 补齐 web_search 事件解析与 Inline 零泄漏提取校验

## 状态

DONE

## 依赖

TASK-028

## 目标

补齐 OpenAI Responses 多 `queries` 解析与流式 `searchEvents` 累积，并基于 `MemoryStreamFilter` 实现 `<<<AI_WEB_CACHE>>>...<<<END_AI_WEB_CACHE>>>` 零泄漏提取、解析与多重可靠性护栏。

## 允许修改范围

- `src/provider/openai-responses.ts`
- `src/types/provider.ts`
- `src/session/session-streaming.ts`
- `src/knowledge/external-cache-extractor.ts`
- `src/knowledge/external-cache-utils.ts`

## 交付要求

1. `parseWebSearchEvent()` 保留完整 `queries` 数组（向后兼容 `query` 字段）。
2. `session-streaming.ts` 累积并透出 `searchEvents` 与 `citations`。
3. `external-cache-extractor.ts` 复用 `MemoryStreamFilter` 提供零泄漏流式过滤与非流式剥离；内置提取指令（仅在触发 `web_search` 且结果公开可复用时输出）。
4. 入库校验护栏：真搜索校验（必须存在 `searchEvents` 或 `citations`）、URL 白名单交集核验、`isPublic !== false` 判定、明显实时词规则过滤，且全链路 Fail-Open。

## 验收标准

- 流式输出中 `<<<AI_WEB_CACHE>>>` 块零泄漏且不落 `sessionData.messages`。
- 未触发搜索或引用 URL 伪造时提取结果被严格丢弃。
