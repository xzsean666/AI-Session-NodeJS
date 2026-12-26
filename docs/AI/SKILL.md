---
name: ai-session-sdk
description: 指导 AI 与开发者正确安装、配置和使用 ai-session (Node.js/TypeScript) 与 ai-session/core (Edge/Cloudflare Workers) SDK。覆盖多 Provider 协议、负载均衡与 Session Pinning、流式输出、知识库 RAG、跨会话持久记忆、工具调用、结构化 JSON 输出、自动上下文压缩、存储适配器与错误处理。
---

# `ai-session` SDK 使用指南（SKILL）

> 本文件同时面向 **AI Agent** 与 **人类开发者**：读完即可零猜测地编写正确、可运行、符合生产规范的 `ai-session` 代码。
>
> - **AI 高密度 API 速查（类型、默认值、限制、已移除旧别名）**：[AI_REFERENCE.md](AI_REFERENCE.md)
> - **Edge / Cloudflare Workers 专题**：[../cloudflare-workers.md](../cloudflare-workers.md)
> - **仓库架构与设计决策**：[ARCHITECTURE.md](ARCHITECTURE.md) / [DECISIONS.md](DECISIONS.md)
> - **可运行示例代码**：[../../examples/](../../examples/)

---

## 1. 30 秒看懂这个 SDK

`ai-session` 是一个**零运行时依赖**的 Node.js / TypeScript AI 会话 SDK，解决业务侧接入大模型时的通用工程问题：

```text
你的应用
  │
  ▼
AIClient（配置 Provider、存储、缓存、全局记忆、hooks）
  │
  └── Session（按 userId + sessionId 隔离）
        ├── 历史持久化：默认 node:sqlite（Node >= 22.5）；可切换 Memory / Redis / D1 / Postgres / CachedStorage
        ├── 上下文压缩：ContextManager 增量摘要（保护 toolCalls / tool 结果配对不被切断）
        ├── 知识库 RAG：双池知识库（`client.knowledge.kb` + `client.knowledge.tag`）、`registerGroups` 多实体嵌套与 `autoRoute` 智能路由、Markdown 分块、代码骨架、FTS5、`createQueryExpander`
        ├── 持久记忆：memory 选项（Scoped Tags 隔离 + `inline` / `async` 提取 + 双语 keywords + RRF 双索引召回）
        ├── 工具调用：chat() 自动多轮执行；chatStream()/stream() 返回组装后的 toolCalls
        ├── 结构化输出：chatJson<T>()（宽容解析 + 可选校验 + 无污染重试/回滚）
        └── Provider 层：CachedProvider（可选响应缓存）→ LoadBalancedProvider（可选负载均衡+Session Pinning）
                         → OpenAI Compatible / Anthropic / Gemini
```

### 两个入口怎么选

| 运行环境 | 导入入口 | 特点 |
| --- | --- | --- |
| Node.js 后端（推荐） | `import { ... } from "ai-session"` | 含 `AIClient`、`SQLiteStorage`、`SQLiteKnowledgeStore`、`SQLiteMemoryStorage`、`nodeKnowledgeFsAdapter`、`nodeMemoryFsMirrorAdapter` |
| Cloudflare Workers / Deno / Edge / 纯自定义存储 | `import { ... } from "ai-session/core"` | **零 Node 内置依赖**（无 `node:fs` / `node:sqlite` / `node:crypto`），直接导出 `Session`、`MemoryManager`、`MemoryStorage`、`D1Storage`、`RedisStorage`、`PostgresStorage`、`LoadBalancedProvider` 等 |

### 安装与环境要求

```bash
pnpm add git+https://github.com/xzsean666/AI-Session-NodeJS.git
```

- Node.js `>= 20.0.0`
- 默认本地 `SQLiteStorage` / `SQLiteMemoryStorage` 基于原生 `node:sqlite`，需要 **Node.js `>= 22.5.0`**（更低版本或 Edge 环境请传自定义 `storage` 或使用 `ai-session/core`）。

---

## 2. 场景决策表（我想做什么 → 用什么）

| 需求 | 推荐用法 |
| --- | --- |
| 最快跑通多轮持久化对话 | `new AIClient({ provider })` + `ai.session({ userId, sessionId, system }).chat(...)` |
| 接入 OpenAI / DeepSeek / OpenRouter / NVIDIA NIM / vLLM / Ollama | `protocol: "openai"` + 对应 `baseUrl` |
| 接入 Claude | `protocol: "anthropic"` + `baseUrl: "https://api.anthropic.com"` |
| 接入 Gemini | `protocol: "gemini"` + `baseUrl: "https://generativelanguage.googleapis.com"` |
| 多 Key / 多节点容灾 + 提高 KV Cache 命中率 | `targets`（或 `baseUrls` / `apiKeys`）+ `sessionAffinity: true` |
| 开关/调节思考模式（Thinking / Reasoning） | `reasoning: false \| "none" \| true \| "low" \| "medium" \| "high" \| { enabled, effort, budgetTokens }` |
| 流式输出到终端 / Web `Response` / Express | `session.stream(...)` → `for await` / `.text()` / `.toReadableStream("sse")` / `.pipeToResponse(res)` |
| 挂载本地文档目录做 RAG | `ai.knowledge.kb.register({ id: "docs", path: "./docs" })` + `knowledge: { kbs: ["docs"] }`（Node 环境） |
| 在 Worker / 无盘环境做 RAG | `knowledge.kb.register({ id: "docs", files: { "a.md": "..." } })` 或 `content: "..."` |
| 多实体/多对象独立 `.md` 目录（支持二级嵌套防串库） | `ai.knowledge.kb.registerGroups({ path, prefix, depth: 2, watch: true })` + `autoRoute: true` |
| 命中单个小文档 KB 时直接注入全文（免切块、防漏召回） | `mode: "full"` + `autoRoute: true`（建议配 `includeTOC: false` 并留足 `maxTokens`） |
| 弱模型（如 30B 关思考）不用预注入稳调知识库 Tool | `ai.knowledge.createTool({ autoRoute: true })`（内置拒答自动重试 1 次；必查场景可传首轮 `toolChoice: { name: "query_knowledge" }`） |
| 全英文知识库 + 非英语提问一键配置 | `...createCrossLingualPreset({ provider, glossary })` |
| 跨会话记住用户偏好/事实（默认后台 `async` 稳存 + 多租户隔离） | `ai.session({ ..., memory: true \| string[] \| SessionMemoryOptions })` |
| 强模型想省掉后台提取调用（单次调用内联提取） | `memory: { enabled: true, extractMode: "inline" }` |
| 让模型自动调用本地函数 | `tools: [{ name, description, parameters, execute }]` + `session.chat(...)` |
| 缓存公共 Tool/MCP 调用与自带 `web_search` 结果（TTL 软硬过期 + Pre-put RAG） | `externalCache: true` + `ToolSpec.knowledgeCache` / `McpAdapterOptions.knowledgeCache` + `SessionOptions.webCache: true` |
| 跨多个会话/项目统一挂载本地工具、任意远程 HTTP MCP 或本地 stdio MCP | `new AIClient({ tools, mcp: [{ id, url, apiKey, apiKeyHeader, headers }], mcpInitPolicy })` 或 `await ai.tools.addMcp(...)`（Node 本地子进程可用 `createStdioMcpClient`） |
| 按需接入免费本地网页搜索 + 正文抓取（零 MCP、仅 `+2` 包） | 可选安装 `webagent-kit` 后使用 `import { attachWebAgentTools } from "ai-session/tools/webagent"`（Node 专用） |
| 稳定拿到结构化 JSON 对象 | `session.chatJson<T>(prompt, { schema, validate, maxParseRetries })` |
| 接 Redis / Cloudflare D1 / PostgreSQL | 注入 `new RedisStorage(...)` / `new D1Storage(...)` / `new PostgresStorage(...)` |
| 热点会话提速 / 重复问答省 Token | `storageCache: true`（L1 会话缓存）、`cache: true`（响应缓存） |
| 监控耗时、重试、故障转移、健康检查 | `hooks: { ... }`、`logger`、`await ai.getHealth()` |
| 撤销上一轮 / 分叉会话 / 导出记录 | `session.rollback()` / `session.fork()` / `session.export("markdown" \| "json")` |

---

## 3. 核心避坑清单（DO / DON'T — AI 生成代码必读）

1. **必须提供 `baseUrl`（或 `baseUrls` / `targets`）**：三个内置 Provider 都会在缺少 `baseUrl` 时直接抛出 `InvalidRequestError`，没有隐式默认 URL。
2. **禁止使用已移除的旧字段名**：
   - 用 `targets`（不是 `endpoints`）
   - 用 `targets[].baseUrl`（不是 `url`）
   - 用 `loadBalance.sessionAffinity`（不是 `loadBalance.pinSession`；但 `SessionOptions.pinSession` 和 `ProviderChatRequest.pinSession` 仍有效，用于单会话/单请求覆盖）
   - 用 `SessionOptions.system`（不是 `SessionOptions.systemContext`；`SessionData.systemContext` 仍是持久化数据结构里的字段名）
3. **知识库必须通过 `client.knowledge` 与 `SessionOptions.knowledge` 配置**：`SessionOptions.system` 仅接受纯字符串系统提示词，不再接受对象形式的知识库配置。
4. **`chatStream()` / `stream()` 默认不自动执行工具循环**：默认只有 `session.chat()` 会在工具含 `execute` 函数时自动执行多轮（默认最多 `maxToolRounds: 5`）；流式场景如需“边吐字边执行工具”，请显式传 `autoExecuteTools: true` 并监听 `chunk.toolEvent`（`type: "call" | "result"`）。另外，多轮工具调用后续轮次失败时，默认 `persistToolsOnError: true` 会保留已执行工具记录以防副作用历史丢失（纯查询场景可设 `false` 回滚）。接入 MCP 可使用零依赖适配器 `fromMcpClient(mcpClient, { include, exclude, prefix, timeoutMs })`、通用远程 Streamable HTTP 客户端 `createHttpMcpClient({ url, apiKey, apiKeyHeader, headers })` 或 Node 专用本地子进程客户端 `createStdioMcpClient({ command, args, env })`（仅从 `"ai-session"` 导出），统一通过 `client.tools` 管理（不内置特定厂商预设，任何远程 MCP 都只需传 URL + 认证头/API Key）；非关键 MCP 可设 `mcpInitPolicy: "warn"` 实现首轮优雅降级（后续可调用 `await ai.tools.retryFailedMcp()` 手动重试）。默认情况下 Session 会继承 `client.tools` 并与 session 级 `tools` 按名合并（如需隔离可设 `inheritClientTools: false`；单轮 `chat(msg, { tools })` 仍会覆盖当轮工具列表）。
5. **启用持久记忆时，退出前优先 `await ai.closeAsync()`**：异步记忆提取在后台串行队列写入；同步 `ai.close()` 会取消待处理的镜像导出定时器，不会等待队列排空。单次测试/断言前可 `await session.flushMemory()` 或 `await ai.flushMemory()`。
6. **共享记忆默认禁止写入**：`shared:*` / `org:*` / `project:*` / `team:*` 标签默认可按需读，但 `allowSharedWrite` 默认 `false`。需要写入共享记忆时必须显式设置 `allowSharedWrite: true`。
7. **`async`（默认）与 `inline` 记忆提取取舍**：SDK 默认使用 **`extractMode: "async"`**（`AIClient` 会自动复用现有 `provider` 作为 `extractProvider`，主回复更快更干净、可命中响应缓存、对 30B 关思考模型稳定得多）。若使用 GPT / Claude / Gemini 等强模型想省掉后台那次小调用，可显式设置 `extractMode: "inline"`（`inline` 会强制 `noCache: true`）。
8. **`chatJson()` 不要把 Schema 拼接到 user 消息文本里**：把 Schema 传给 `options.schema`，SDK 会自动转换为原生 `responseFormat`（OpenAI 兼容 `json_schema` / Gemini `responseSchema`）并作为临时指令注入，失败时自动回滚，保证持久化历史干净。支持 `schemaName`、`strict`（默认 `false`）与 `structuredOutput: "auto" | "none"`。
9. **在 `ai-session/core` 中使用知识库与记忆编排**：`core` 已直接导出 `KnowledgeService`、`InMemoryKnowledgeStore`、`IKnowledgeStore` 以及零 `node:*` 依赖的 `MemoryManager`；如需本地目录同步或 `mirrorDir` 落盘，请在 Node 入口 `"ai-session"` 使用或显式调用 `KnowledgeService.registerFsAdapter()` / `MemoryManager.registerFsMirrorAdapter()`。
10. **排查 `reasoning` 内容**：`OpenAICompatibleProvider.chat()` 不会在 `content` 为空时把 `reasoning_content` 拷贝进 `content`；请单独读取 `result.reasoning`。
11. **多实例并发写冲突**：同进程多个 `Session` 实例共享同一 `storage` 时会自动通过 WeakMap 键控锁串行化并按版本刷新；跨进程/多副本并发修改同一会话时，内置存储适配器通过 `compareAndSwapSession` 抛出 `ConflictError`（并自动丢弃本地过期缓存，下次调用重新加载最新状态）。
12. **长会话注意调大 `maxContextTokens`**：默认 `4096` 偏小，使用 128k–200k 上下文模型时建议在 `contextOptions.maxContextTokens` 中显式调大。
13. **`createTool()` 不重复返回正文 `chunks`**：返回结构为 `{ matchedKbs, matchedTags, injectedTokens, context, sources }`，其中 `sources` 仅含元数据（`pool` / `sourceId` / `docId` / `heading` / `score`），正文只在 `context` 中出现一次。
14. **强制 `toolChoice` 不会死循环 + 弱模型拒答自动重试**：`session.chat()` / `stream()` 仅在第 0 轮应用强制 `toolChoice`（`"required"` 或 `{ name }`），第 1 轮起自动切回 `"auto"`；挂载单个只读 `ai.knowledge.createTool()` 且 `toolChoice` 为 `"auto"`/未传时，若模型在 `session.chat()` 未调工具却回复“无法查看/没有权限”等拒答话术，SDK 自动丢弃该拒答并强制重试 1 次调工具（流式 `stream()` 边吐字无法撤回，弱模型建议显式传首轮 `toolChoice: { name: "query_knowledge" }`）。
15. **`mode: "full"`、预算跳过与路由规模边界**：
    - `mode: "full"` **按单个已命中的 KB 生效**（不会加载未命中的其他 KB），跳过切块与 FTS5/词法检索，直接注入该 KB 全文；使用 `registerGroups` + `autoRoute` 时仅注入路由命中的那 1–2 个 KB。
    - `buildContext()` 中若单个 chunk（尤其是 `mode: "full"` 整份文档）的 token 数超过 `maxTokens`，会被**整块跳过而非截断**，请确保预算大于目标文档体积（并同步调大 `contextOptions.maxContextTokens`）。
    - `autoRoute` 的可选 `routerProvider`（LLM 兜底路由）仅在候选 KB 数量 `<= 40` 时生效；超过 40 个 KB 时返回空，请依赖规范的 `id` / `group` / `title` / `aliases` 确定性路由，或在业务层先缩小候选集再传入。
16. **异步知识库适配器 & SQLite `trigram` 分词器**：
    - `D1KnowledgeStore` / `PostgresKnowledgeStore` 实现的是异步接口 **`IAsyncKnowledgeStore`**，目前**不能**直接传入 `AIClientOptions.knowledge.store`（该字段与 `KnowledgeService` 要求同步 `IKnowledgeStore`）；在 D1/PostgreSQL 中使用知识库时请直接调用这两个 store 实例。
    - `AIClient` 默认 SQLite 知识库/记忆存储使用 `tokenizer: "unicode61"`；可在 `knowledge: { tokenizer: "trigram" }` / `memory: { tokenizer: "trigram" }` 中显式开启（仅对新建表生效，增强 CJK / 代码子串匹配）。

---

## 4. 常用场景标准写法（可复制模板）

### 4.1 快速开始（默认 SQLite 持久化）

```ts
import { AIClient } from "ai-session";

const ai = new AIClient({
  provider: {
    protocol: "openai",
    baseUrl: process.env.AI_BASE_URL || "https://api.openai.com/v1",
    apiKey: process.env.AI_API_KEY,
    model: process.env.AI_MODEL || "gpt-4o",
  },
  // dbPath: "./data/ai-session.db", // 默认值
});

const session = ai.session({
  userId: "user_1001",
  sessionId: "chat_001",
  system: "你是一个简洁可靠的编程助手。",
});

const reply = await session.chat("你好，用一句话介绍 Node.js。");
console.log(reply.content);

// 进程重启后用同一 userId + sessionId 即可恢复历史
const loaded = await ai.loadSession("user_1001", "chat_001");
console.log(await loaded?.getMessageCount());

await ai.closeAsync();
```

### 4.2 多 Provider 与思考模式（Reasoning）控制

```ts
// Anthropic 示例（baseUrl 传到域名或 /v1 均可，自动补全 /v1/messages）
const claude = new AIClient({
  provider: {
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKey: process.env.ANTHROPIC_API_KEY,
    model: "claude-sonnet-4-20250514",
  },
  reasoning: false, // 全局默认关闭；可在 session 或单次 chat 中覆盖
});

// Gemini 示例（baseUrl 传到域名或 /v1beta 均可，自动补全 /v1beta/models/{model}:generateContent）
const gemini = new AIClient({
  provider: {
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: process.env.GEMINI_API_KEY,
    model: "gemini-2.5-flash",
  },
});

const s = claude.session({ userId: "u1", sessionId: "s1" });
const quick = await s.chat("只回复 OK");
const deep = await s.chat("推导快速排序最坏时间复杂度", {
  reasoning: { enabled: true, budgetTokens: 2048 }, // 或 true / "low" / "medium" / "high"
});
console.log(deep.reasoning, deep.content);
```

### 4.3 负载均衡、主备容灾与 Session Pinning

```ts
const ai = new AIClient({
  sessionAffinity: true, // 开启后同一 sessionId 锁定同一健康节点，提升 KV/Prefix Cache 命中率
  provider: {
    protocol: "openai",
    model: "deepseek-chat",
    targets: [
      { baseUrl: "https://primary.example.com/v1", apiKey: process.env.KEY_PRIMARY, weight: 3 },
      { baseUrl: "https://backup.example.com/v1", apiKey: process.env.KEY_BACKUP, weight: 1 },
    ],
    loadBalance: {
      strategy: "priority", // "round-robin" | "random" | "weighted" | "priority"
      cooldownMs: 30_000,   // 429 冷却时长
      repinOnFailover: true,
      failoverOnAuthError: true, // 仅在存在不同 apiKey 的备用节点时对 401/403 故障转移
    },
  },
});

const session = ai.session({ userId: "u1", sessionId: "sticky-1" });
const res = await session.chat("你好");
console.log(res.target?.baseUrl, session.getPinnedTargetInfo());
```

### 4.4 流式输出（`session.stream()` / Web Response / Node HTTP）

```ts
const stream = await session.stream("写一首关于 TypeScript 的俳句。");

// 方式 A：直接遍历分片
for await (const chunk of stream) {
  if (chunk.reasoning) process.stderr.write(chunk.reasoning);
  if (chunk.delta) process.stdout.write(chunk.delta);
}

// 方式 B：直接拿到完整结果（注意：同一 SessionStream 只能消费一次）
// const text = await stream.text();
// const { content, reasoning, usage } = await stream.finalResult();

// 方式 C：转成 Web ReadableStream（Edge / Fetch API）
// return new Response(stream.toReadableStream("sse"), {
//   headers: { "Content-Type": "text/event-stream; charset=utf-8" },
// });

// 方式 D：直接写入 Node.js / Express / Fastify ServerResponse
// await stream.pipeToResponse(res, { format: "sse" });
```

### 4.5 双池知识库 RAG（应用知识库 `.kb` + 租户 Tag 知识库 `.tag`）

```ts
// 1. 注册应用级公共知识库（ai_kb_*，物理隔离）
await ai.knowledge.kb.register({
  id: "product",
  description: "产品功能与 FAQ 文档",
  path: "./docs",
  mode: "rag", // "rag" (默认) | "skeleton" (代码签名) | "full"
});

// 2. 写入用户私有 / 组织共享 Tag 知识库（ai_tag_kb_*，物理隔离）
ai.knowledge.tag.upsert({
  userId: "dev_1",
  tags: ["notes"], // 自动解析为 user:dev_1:notes；共享域需 allowSharedWrite: true
  docId: "runbook",
  description: "个人开发备忘",
  content: "# 备忘\n生产发布前执行全量测试。",
});

// 3. 在 Session 内使用（system 保持纯 string）
const ragSession = ai.session({
  userId: "dev_1",
  sessionId: "docs_qa",
  system: "你是本项目的架构专家，请严格依据知识库回答。",
  knowledge: {
    kbs: ["product"],
    readTags: ["notes"],
    maxTokens: 2000,
    limit: 15,
  },
});

const ans = await ragSession.chat("VIP 订单的退款规则是什么？");
console.log(ans.content);

// 4. 脱离 Session 独立调用（适合任意外部模型 / 实时会话 / 第三方 Agent）
const ext = await ai.buildExternalContext({
  userId: "dev_1",
  query: "发布前注意什么？",
  knowledge: { kbs: ["product"], readTags: ["notes"], maxTokens: 1500 },
  memory: { readTags: ["default"], maxTokens: 500 },
});
const kbTool = ai.knowledge.createTool({
  name: "query_knowledge",
  kbs: ["product"],
  userId: "dev_1",
  readTags: ["notes"],
});
// 退出时如有开启 watch: true，记得 ai.close() / await ai.closeAsync()
```

无盘环境（Worker / R2 / KV / 内存）：把 `path: "./docs"` 替换为 `files: { "faq.md": "# FAQ\n..." }` 或 `content: "# 手册\n..."`。

**`mode` 取值说明（粒度为单个 KB，不是全局加载）**：
- `"rag"`（默认）：按 Markdown 标题切块并走 FTS5 / 词法（+ 可选 `vectorSearch`）检索，适合单 KB 文档较大或内容跨主题的场景。
- `"full"`：不对该 KB 切块、跳过检索，一旦该 KB 被选中/路由命中，直接注入整份内容（配合 `autoRoute` 时不会加载其他未命中 KB）。通常可搭配 `includeTOC: false` 并确保 `maxTokens` 大于单文档体积。
- `"skeleton"`：提取 JS/TS 代码签名与类型骨架并跳过检索，适合代码上下文注入。

### 4.6 跨会话持久记忆（Scoped Tags）

```ts
const s1 = ai.session({
  userId: "u1",
  sessionId: "s1",
  memory: {
    readTags: ["shared:company-sop", "coding"], // 可读共享域 + 自己的私有 tag
    writeTags: ["coding"],                      // 默认仅允许写私有域（allowSharedWrite: false）
  },
});

await s1.chat("记住：我偏好 TypeScript strict mode 和深色主题。");
await s1.flushMemory(); // 确保后台提取队列落盘

// 手动写入 / 检索
await s1.remember({
  summary: "项目默认使用 pnpm 和 Vitest",
  kind: "rule",
  pinned: true,
});
const recalled = await s1.recall("TypeScript 主题");
console.log(recalled.map((m) => m.memory.summary));

// 跨会话自动召回
const s2 = ai.session({ userId: "u1", sessionId: "s2", memory: ["coding"] });
const r2 = await s2.chat("帮我推荐一个代码检查配置");
console.log(r2.content);

// 全局管理接口
console.log(await ai.memory.getStats("user:u1"));
```

#### `async`（默认）vs `inline` 记忆提取怎么选

- **`async`（默认，无需额外配置）**：AI **先专心返回干净回复**，后台再单独发一次小请求整理 JSON 记忆。`AIClient` 会**自动复用你的现有 `provider`**（不需要第二个模型或新 API Key）。
- **`inline`（强模型可选省调用）**：让 AI **一边回答问题、一边在末尾塞隐藏 JSON**（1 次调用干两件事）。强制禁用响应缓存（`noCache: true`），且在 30B 快模型（`reasoning: false`）下偶发漏吐 `<<<AI_MEMORY>>>`。

| 对比项 | `async`（默认） | `inline`（强模型可选） |
| :--- | :--- | :--- |
| 主回复延迟 | **更快**（后台异步提取） | 需等隐藏 JSON 生成完 |
| 主回复干净度 | **天然干净**（主提示词无提取规则） | 靠流式状态机剥离边界标签 |
| 30B 关思考稳定性 | **高**（专职生成 JSON，实测稳定） | 偶发漏提取 |
| 响应缓存 `cache: true` | **可正常命中** | 强制禁用 `noCache: true` |
| 调用次数 | 2 次（后台多一次小调用） | 1 次 |

```ts
const ai = new AIClient({
  provider, // 默认 extractMode: "async"，自动复用这个 provider（reasoning: false）
  memory: {
    enabled: true,
    // extractProvider: fastProvider, // 可选：单独指定更便宜的小模型
    // extractMode: "inline",         // 可选：用强模型时切回单次内联提取以省调用
    extractLanguage: "auto",          // 默认: 用户语言 summary + 双语 keywords（可设 "en"）
  },
});

const session = ai.session({ userId: "u1", sessionId: "s1", memory: true });
await session.chat("我平时偏好深色主题，工作流里统一用 pnpm 和 TypeScript");
await ai.flushMemory(); // 需要立刻查询记忆或退出进程前调用（closeAsync() 内部也会自动 flush）
```

### 4.7 工具调用（Tool / Function Calling）与通用 MCP 注册表

```ts
import { AIClient } from "ai-session";

// 在 AIClient 层统一注册：本地自定义工具 + 任意远程 HTTP MCP + 自定义 MCP client（零依赖，Node 与 Worker 通用）
const ai = new AIClient({
  provider: { protocol: "openai", baseUrl: "...", apiKey: "...", model: "..." },
  // 1. 本地自定义工具（同步挂载，适合任意项目自己的本地函数）
  tools: [
    {
      name: "get_weather",
      description: "查询指定城市的当前天气",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      execute: async ({ city }) => ({ city, tempC: 22, condition: "sunny" }),
    },
  ],
  // 2. 任意远程 Streamable HTTP MCP（首次对话自动连接；不写死任何厂商，只填 URL + 认证即可）
  mcp: [
    // 示例 A：Google Maps 官方远程 MCP（https://mapstools.googleapis.com/mcp）
    {
      id: "google-maps",
      url: "https://mapstools.googleapis.com/mcp",
      apiKey: process.env.GOOGLE_MAPS_API_KEY!,
      apiKeyHeader: "X-Goog-Api-Key",
      include: ["search_places"], // 可选：只暴露需要的工具
    },
    // 示例 B：任意其他远程 MCP（默认使用 Authorization: Bearer <apiKey>，也可直接传 headers）
    // { id: "crm", url: "https://crm.example.com/mcp", apiKey: process.env.CRM_KEY, prefix: "crm_" },
    // { id: "custom", url: "https://my-mcp.example.com/mcp", headers: { "X-Custom-Token": "..." } },
  ],
  // 3. 可选：非关键 MCP 失败时降级放行（默认 "throw" 快速暴露配置错误）
  // mcpInitPolicy: "warn",
});

// 4. 也可以随时动态添加 / 移除（已创建的 session 下轮自动生效）
// ai.tools.add({ name: "my_local_tool", description: "...", execute: async (args) => ({ ok: true }) });
// await ai.tools.addMcp({ id: "my-mcp", client: existingMcpClient, prefix: "my_" });
// Node 本地 stdio MCP 子进程（仅从 "ai-session" 导出）：
// const stdio = createStdioMcpClient({ command: "npx", args: ["-y", "your-mcp-server"] });
// await ai.tools.addMcp({ id: "local-stdio", client: stdio, close: () => stdio.close() });
// await ai.tools.retryFailedMcp(); // 若开启 mcpInitPolicy: "warn"，可按需重试失败服务
// await ai.tools.removeSource("my-mcp");

const agent = ai.session({
  userId: "u1",
  sessionId: "agent_1",
  maxToolRounds: 5,
  // 默认继承 ai.tools 并与 session.tools 按名合并；不需要全局工具时传 inheritClientTools: false
});

// chat() 自动完成：模型按需发起调用 → 执行本地工具 / 远程 MCP → 回传 role: "tool" → 返回最终答复
const reply = await agent.chat("帮我找东京涩谷评分高的拉面店，顺便查一下东京天气。");
console.log(reply.content, reply.toolRounds);

// 退出时关闭已连接的远程 MCP 会话
await ai.closeAsync();
```

#### 可选插件：`ai-session/tools/webagent`（进程内接入 `webagent-kit`，零 MCP 依赖）

**1. 安装方式（默认纯净零依赖，按需加装）：**

- **纯净安装（不带网页搜索）**：只装 `ai-session`（`+1` 包，零传递依赖）。
- **按需启用网页搜索**：额外安装 `webagent-kit`（只多 `+2` 包：`webagent-kit` + `zod`，无需 `@modelcontextprotocol/sdk`）：

```bash
pnpm add git+https://github.com/xzsean666/webagent-kit.git#b92ba461ecc185ca51d639817123a7313ad2a1e9
```

`pnpm` v10+/v12 安装 Git 依赖时，必须在 `pnpm-workspace.yaml` 的 `allowBuilds` 中填入**精确解析的 codeload tarball key**（裸写 `webagent-kit: true` 会被拒绝）：

```yaml
allowBuilds:
  "webagent-kit@https://codeload.github.com/xzsean666/webagent-kit/tar.gz/b92ba461ecc185ca51d639817123a7313ad2a1e9": true
```

*(升级 `webagent-kit` 时，同步替换 `package.json` 和 `pnpm-workspace.yaml` 里的 commit hash 即可。)*

**2. 一行接入（完整可复制模板）：**

```ts
import { AIClient } from "ai-session";
import { attachWebAgentTools } from "ai-session/tools/webagent";

const ai = new AIClient({
  provider: { protocol: "openai", baseUrl: "...", apiKey: "...", model: "..." },
  externalCache: true, // 可选：搭配 knowledgeCache: true 自动缓存在线结果
});

// 进程启动时挂载一次（全会话自动继承；不需要的会话可传 inheritClientTools: false）
const web = await attachWebAgentTools(ai, {
  prewarm: true, // 启动时预热 RustXNG（约 0.4s），消除首个用户请求的冷启动
  restrictFetchToSearchResults: true, // web_fetch 仅允许抓取本次搜索返回过的 URL（有界 LRU）
  knowledgeCache: true, // 自动校验 ok === true 防误缓存，提取 sources，命中缓存自动回填 seenUrls
  clientOptions: {
    defaultTimeoutMs: 20_000,
    // idleTimeoutSeconds: 0, // 默认已是 0（常驻不退）
    // mode: "remote", baseUrl: process.env.WEBAGENT_REMOTE_URL, // 多副本服务推荐远程共享实例
  },
  searchToolOptions: {
    defaultMaxResults: 5,
    // enrichTopResults: 2, // 默认已是 2（单轮搜索顺带抓取前 2 条 Markdown 正文）
    // enrichMaxChars: 2_000,
  },
  fetchToolOptions: {
    maxContentChars: 8_000,
  },
});

// 对话中模型会自动调用 web_search / web_fetch
const session = ai.session({
  userId: "u1",
  sessionId: "web_1",
  system: "回答时效性/版本类问题前先调用 web_search（优先使用简洁英文关键词），仅依据返回内容作答并附上来源 URL。",
  maxToolRounds: 4,
});
const reply = await session.chat("Summarize 3 new features in TypeScript 5.8.");
console.log(reply.content, reply.toolRounds);

// 可选：查看/手动操作白名单或预热状态
console.log("seenUrls:", web.seenUrls.size);

// 服务退出时自动幂等关闭内部创建的 WebAgentClient（零残留 rustxng 进程）
await ai.closeAsync();
```

**3. 关键配置默认值（`createWebAgentTools` / `attachWebAgentTools`）：**

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `client` | 未传（内部新建） | 若传入外部共享 `WebAgentClient`，`ownsClient = false`，`ai.closeAsync()` 不会误关它 |
| `clientOptions.idleTimeoutSeconds` | `0` | 常驻活跃不自动退出，避免空闲 5 分钟后再次冷启动（如需省内存可设 `300`） |
| `prewarm` | `false` | 设 `true` 会在挂载时立即等待 RustXNG 就绪；也可手动调 `await web.warmup()` |
| `includeFetch` | `true` | 同时注册 `web_search` 与 `web_fetch`；设 `false` 则只挂 `web_search` |
| `searchToolOptions.enrichTopResults` | `2`（`includeFetch: false` 时为 `0`） | 单轮搜索自动抓取前 2 条网页正文 Markdown（减少往返、降低小模型幻觉）；设 `0` 关闭 |
| `searchToolOptions.enrichMaxChars` | `2000` | 每条预抓取正文的字符上限 |
| `restrictFetchToSearchResults` | `false` | 推荐设 `true`，防止模型让 `web_fetch` 抓取未搜索过的任意 URL |
| `maxSeenUrls` | `2000` | `seenUrls` 有界 LRU 上限，防长驻进程内存泄漏 |
| `knowledgeCache` | `false` | 支持 `true`、`ToolKnowledgeCacheOptions` 或 `{ search?, fetch? }`；内置 `ok === true` 保护与 `sources` 提取 |
| `sourceId` | `"webagent-kit"` | 注册在 `client.tools` 上的来源 ID，可用 `await ai.tools.removeSource("webagent-kit")` 卸载 |

**4. 部署环境与避坑清单：**

- **服务器直连（无代理，推荐）**：直接运行即可，RustXNG 原生 `/scrape` 负责 Markdown/PDF 抓取，免 Key `full` profile + 智能去重重排 + `enrichTopResults: 2` 开箱即用。
- **本地开发有代理**：启动时带上 `NODE_USE_ENV_PROXY=1 NO_PROXY=127.0.0.1,localhost`。当 RustXNG `/scrape` 因代理拒绝直连时，`webagent-kit` 会自动切换为零依赖安全 HTML→Markdown 兜底（严格拦截私网/回环/重定向 SSRF）。
- **多副本容器**：建议单独部署 1 个常驻 `rustxng` 实例，业务容器传 `clientOptions: { mode: "remote", baseUrl: process.env.WEBAGENT_REMOTE_URL }`，发版重启零冷启。
- **必须禁用模型内置 `web_search`**（如 OpenAI Responses API），否则模型可能绕过 `webagent-kit`。
- **优先英文关键词检索**：免 Key `full` profile 下英文关键词召回率和排序明显优于中文长句；在 `system` 里提示模型仅根据返回内容回答，不要猜版本号/代号。
- **运行时边界**：仅限 Node.js，切勿导入 `ai-session/core` 或 Edge/Workers bundle；未安装 `webagent-kit` 时调用会抛出含安装与 `allowBuilds` 提示的 `InvalidRequestError`。
- **首次下载慢 / Docker 预置**：RustXNG 二进制（~33 MB）默认在首次运行时懒下载到 `${XDG_CACHE_HOME:-$HOME/.cache}/webagent-kit/rustxng/...`，CI/Docker 可用 `curl -fL` 预下载并通过 `clientOptions.binaryPath`（或 `WEBAGENT_BINARY_PATH`）指定，详见 `webagent-kit/docs/AI/SKILL.md`。

**封装自定义 `ToolSpec` 的实用建议：**
- **密钥放闭包里，不进 `parameters`**：API Key、Token 等凭证由工厂函数传入并在 `execute` 闭包内读取，绝不要暴露在 JSON Schema 中让模型传参。
- **透传 `context.signal`**：内部调用 `fetch` 等异步 IO 时务必传入 `signal: context.signal`，确保 `toolTimeoutMs` 和请求取消能真正中断底层请求。
- **裁剪返回体、控制 Token**：外部 API 返回往往很臃肿，只提取模型真正需要的字段（有 FieldMask 的接口尽量指定最小字段集以控费）。
- **校验并钳制模型传参**：`execute` 入口校验必填字符串并限制分页/`limit` 上下限；失败时直接 `throw new Error(...)`，SDK 会自动序列化为 `{ error }` 回传给模型自恢复。
- **写清 `description` 与多源 `prefix`**：清晰描述“何时调用、返回什么”能显著提升模型自主调用准确率；接入多个 MCP 且可能重名时，建议配置 `prefix` 区分来源。
- **注意副作用边界**：含写操作/计费副作用的工具尽量挂在特定 `Session`（或配合 `inheritClientTools: false`），避免无意暴露给全部会话。
- **与 OpenAI Responses API 原生内置工具混用**：设置 `apiMode: "responses"` 后，可在单轮 `chat(msg, { customOptions: { tools: [{ type: "web_search" }] } })` 或 `stream(...)` 中传入 `{ type: "web_search" }` 等官方内置工具；SDK 会自动将其与 `request.tools` 函数工具合并进 `payload.tools`（同名函数以显式传入为准，建议挂在会话单轮而非 `AIClient` 全局 `provider.customOptions`，避免 `chatJson()` / 后台异步记忆提取误触搜索）。

### 4.8 结构化 JSON 输出（`chatJson`）

```ts
const result = await session.chatJson<{ name: string; score: number }>(
  "从 'Alice got 95' 提取姓名和分数。",
  {
    schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        score: { type: "number" },
      },
      required: ["name", "score"],
    },
    // 可选：接入 Zod / Valibot 等运行时校验
    validate: (raw) => {
      const obj = raw as { name?: unknown; score?: unknown };
      if (typeof obj?.name !== "string" || typeof obj?.score !== "number") {
        throw new Error("Invalid shape");
      }
      return { name: obj.name, score: obj.score };
    },
    maxParseRetries: 1,
  }
);
console.log(result.data);
```

### 4.8.1 公共外部知识缓存（Tool/MCP 结果 + 模型自带 `web_search`）

```ts
import { AIClient } from "ai-session";

const ai = new AIClient({
  provider: { protocol: "openai", apiMode: "responses", baseUrl: "...", apiKey: "...", model: "gpt-4o" },
  externalCache: true, // 共享 SQLite 连接，独立表族 ai_ext_cache_entries + ai_ext_cache_fts
  mcp: [
    {
      id: "docs",
      url: "https://example.com/mcp",
      knowledgeCache: {
        default: { volatility: "medium" }, // 软 14d / 硬 90d
        perTool: { get_live_price: false }, // 排除实时工具
      },
    },
  ],
  tools: [
    {
      name: "lookup_spec",
      description: "查询公开规范文档",
      knowledgeCache: true, // 默认 short: 软 1d / 硬 7d；Fresh 命中 0ms 返回，Stale 自动重跑刷新
      execute: async (args) => ({ spec: `spec for ${args.name}` }),
    },
  ],
});

// 保守模式 Pre-put RAG + inline <<<AI_WEB_CACHE>>> 零泄漏提取（不推流、不落历史）
const session = ai.session({ userId: "u1", sessionId: "s1", webCache: true });
await session.chat("Node.js 22 LTS 发布时间？");

// 可选：向 Agent 暴露独立只读缓存查询工具（与权威 query_knowledge 隔离）
const cacheTool = ai.knowledge.cache!.createTool(); // 默认工具名: "query_external_cache"
```

### 4.9 存储适配器与 `ai-session/core`（Edge / 外部数据库）

```ts
// 外部数据库适配器（零依赖 duck-typed，可直接从 "ai-session" 或 "ai-session/core" 导入）
import { AIClient, RedisStorage, D1Storage, PostgresStorage } from "ai-session";

const redisStorage = new RedisStorage(redisClient, { prefix: "app", ttlSeconds: 86400 });
// flavor 默认 "auto" 自动适配 node-redis v4+ 和 ioredis

const d1Storage = new D1Storage(env.DB);
await d1Storage.init();

const pgStorage = new PostgresStorage(pgPool);
await pgStorage.init();

// 需启用 SQLite FTS5 trigram（增强 CJK / 代码子串匹配）时，可在 AIClient 中直接透传：
// knowledge: { tokenizer: "trigram" }, memory: { tokenizer: "trigram" }
// 注意：D1KnowledgeStore / PostgresKnowledgeStore 为异步 IAsyncKnowledgeStore，需直接调用，
// 不能直接传给 AIClientOptions.knowledge.store（要求同步 IKnowledgeStore）。

// 纯运行时无关用法（零 Node 内置模块导入）
import { Session, OpenAICompatibleProvider, ContextManager, MemoryStorage } from "ai-session/core";

const coreSession = new Session({
  userId: "u1",
  sessionId: "edge-1",
  system: "Running on the edge.",
  storage: new MemoryStorage(), // 或 new D1Storage(env.DB)
  provider: new OpenAICompatibleProvider({
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: env.AI_API_KEY,
    model: "gpt-4o-mini",
  }),
  contextBuilder: new ContextManager({ maxContextTokens: 4096 }),
});
```

### 4.10 可观测性、缓存与错误处理

```ts
import {
  AIClient,
  AuthenticationError,
  ConflictError,
  createOTelHooks,
  RateLimitError,
  ProviderError,
  InvalidRequestError,
  StorageError,
} from "ai-session";

// 可选：零依赖接入 @opentelemetry/api（无需 SDK 内置依赖）
// const otelHooks = createOTelHooks({ tracer: trace.getTracer("app"), meter: metrics.getMeter("app") });

const ai = new AIClient({
  provider: { protocol: "openai", baseUrl: "...", apiKey: "...", model: "..." },
  cache: true,        // 开启 ResponseCache（纯 JS SHA-256，命中返回 cached: true）
  storageCache: true, // 开启 L1 内存 LRU 会话缓存
  contextOptions: {
    maxContextTokens: 4096,
    compactThresholdRatio: 0.75,
    keepRecentMessages: 4,
    autoCompact: true,
  },
  hooks: {
    onRequestEnd: (e) => console.log(`[${e.protocol}] ${e.durationMs}ms cached=${e.cached}`),
    onFailover: (e) => console.warn(`failover from #${e.fromIndex}: ${e.reason}`),
    onCompact: (e) => console.log(`compacted ${e.compactedMessages}/${e.totalMessages}`),
  },
});

const health = await ai.getHealth();
console.log(health.ok, health.cache?.hitRate, health.storage.type);

try {
  await session.chat("hi");
} catch (err) {
  if (err instanceof RateLimitError) { /* 429 */ }
  else if (err instanceof AuthenticationError) { /* 401/403 */ }
  else if (err instanceof InvalidRequestError) { /* 参数错误 */ }
  else if (err instanceof ProviderError) { /* 上游 HTTP / 网络错误，看 err.statusCode */ }
  else if (err instanceof ConflictError) { /* 并发版本冲突，可重试（SDK 已自动清理本地过期缓存） */ }
  else if (err instanceof StorageError) { /* 存储异常 */ }
  throw err;
}
```

---

### 4.11 全英文知识库 + 非英语用户提问最佳实践

推荐**知识库统一英文**，记忆默认开启**双语 `keywords` 枢纽索引**（`extractLanguage: "auto"`，也可用 `"en"` 强制英文摘要）：

```ts
import { AIClient, createQueryExpander } from "ai-session";

// 方式 A（推荐，0 额外翻译 RTT，支持换词重试）：挂载 createTool()
// 默认 description 已包含跨语言关键词检索、实体保护与同义词重试指引
const kbTool = ai.knowledge.createTool({
  kbs: ["billing", "api-docs"],
  userId: "user_001",
  readTags: ["notes"],
});

const session = ai.session({
  userId: "user_001",
  sessionId: "s_001",
  system: "Always answer in the same language as the user.",
  tools: [kbTool],
});

// 方式 B（每轮自动预检索）：内置轻量 createQueryExpander（ASCII 快路径 + Glossary + LRU 缓存 + 超时 fail-open）
// searchKnowledge 会保留原 query 与扩展 query 做双路 RRF 融合，避免丢原语言专有名词
const expandQuery = createQueryExpander({
  provider: fastProvider, // 可选：不传时仅做 Glossary 零延迟扩展
  glossary: { "返金": ["refund", "return policy"], "退款": ["refund", "return policy"] },
  cacheSize: 256,
  timeoutMs: 1500,
});

const autoSession = ai.session({
  userId: "user_001",
  sessionId: "s_002",
  knowledge: {
    kbs: ["billing", "api-docs"],
    fallbackOnNoMatch: true, // 仅在原 query 与扩展 query 都未命中时兜底，不稀释真实命中
    transformQuery: expandQuery,
  },
  memory: {
    enabled: true,
    retrieval: { transformQuery: expandQuery }, // 记忆侧对称支持
  },
});

// 持久记忆语言策略：默认 "auto"（原语言 summary + 双语 keywords），也可设为 "en"（纯英文 summary + keywords）
const ai = new AIClient({
  provider: { protocol: "openai", baseUrl: "...", apiKey: "...", model: "..." },
  memory: {
    enabled: true,
    extractLanguage: "en", // 可选: "auto" | "match" | "en"
  },
});
```

### 4.12 多实体目录自动挂载 + 智能实体路由（独立隔离 KB）

当目录下有很多结构相似的 `.md`（例如多个产品、站点、租户手册、项目条目等，彼此包含相似的通用章节标题），直接混在同一个 KB 里容易出现词法误命中与跨对象串扰。使用 `kb.registerGroups()` + `autoRoute` 可将每个对象挂载为物理隔离的独立 KB，并在每轮对话中只加载命中的那 1–2 个 KB：

#### `mode: "rag"` vs `mode: "full"` 怎么选（均仅作用于命中的 KB）

| 单对象文档特征 | 推荐 `mode` | 特点与建议配置 |
| :--- | :--- | :--- |
| 单份 `.md` 较小（例如数百～数千字），希望完整理解上下文 | `"full"` | 命中目标 KB 后跳过切块与检索，直接注入该 KB 全文，规避同义词/口语问法及分词漏召回；建议 `includeTOC: false` 并确保 `maxTokens` ≥ 单份文档 token 数 |
| 单份 `.md` 较大，或包含大量无关章节 | `"rag"`（默认） | 仅注入目标 KB 内检索命中的段落，控制 token 消耗；非英语/同义查询建议搭配 `transformQuery` 或 `vectorSearch` |

```ts
import { AIClient, createCrossLingualPreset } from "ai-session";

// 可选：一键开启跨语言预设（知识库 + 持久记忆共享同一个 createQueryExpander）
const ai = new AIClient({
  provider,
  ...createCrossLingualPreset({
    provider: fastProvider, // 可复用同一个 provider（reasoning: false）
    glossary: { "返金": ["refund", "return policy"], "退款": ["refund", "return policy"] },
  }),
});

// 可选：接入外部 keyword-semantic-service（传 baseUrl 即自动开启：扩词 + 整句向量检索 + KB 切块自动同步，零依赖 fail-open）
const aiWithRemoteExpand = new AIClient({
  provider,
  keywordExpand: {
    baseUrl: "http://127.0.0.1:8787",
    apiKey: process.env.KEYWORD_API_KEY,
    langs: ["zh", "en", "ja"],
    topK: 6,
    minScore: 0.55,       // MiniLM-L12-v2 校准默认 0.55
    namespace: "my-app",
    autoIngest: false,    // 默认 false，避免私有查询词污染共享词库
    vectorSearch: true,   // 默认 true：自动接入 POST /v1/kb/search 做 BM25 + 向量 RRF 融合
    vectorMinScore: 0.3,  // MiniLM-L12-v2 校准默认 0.3
    syncVectors: true,    // 默认 true：KB/tag 增删改时 fail-open 同步向量切片
  },
});

// 自动发现子目录和/或独立 .md 文件，每个对象挂载为独立物理隔离 KB
// 自动读取 frontmatter（title / description / aliases）或首行 # 标题；watch: true 支持热增删改
await ai.knowledge.kb.registerGroups({
  path: "./data/entities",
  prefix: "ent-",
  layout: "auto", // "auto" | "subdirs" | "files"
  depth: 2,       // 支持二级嵌套如 group-a/item-alpha/ 或 group-b/item-alpha/（自动写入 [group: group-a]）
  mode: "full",   // "full"（命中后给该对象全文）| "rag"（命中后在该对象内切块检索，默认）
  watch: true,
});

// 方式 A：预注入 + 自动路由（1 次主模型调用，不漏查、只注入命中的 KB）
const session = ai.session({
  userId: "u1",
  sessionId: "s1",
  system: "Always answer in the user's current language.",
  knowledge: {
    autoRoute: { maxKbs: 1 }, // 同名多分支/对比场景可设 maxKbs: 2；也支持 routerProvider 做兜底
    includeTOC: false,        // mode: "full" 时通常无需额外目录摘要
    maxTokens: 4000,          // 须大于单份目标文档 token 数，否则该文档会被整块跳过
  },
});

// 方式 B：弱模型稳定 Tool 调用（按需查询：隐藏大 enum + 工具内自动路由 + 强描述引导 + 拒答自动重试 1 次）
const smartTool = ai.knowledge.createTool({
  name: "query_knowledge",
  autoRoute: { maxKbs: 2 },
});
const toolSession = ai.session({
  userId: "u1",
  sessionId: "s2",
  system: "Always answer in the user's current language.",
  tools: [smartTool],
});
// 未传 toolChoice 时遇拒答自动重试 1 次；必查场景也可显式强制首轮，第 2 轮自动切回 "auto" 防死循环
await toolSession.chat("group-a item-alpha specs?", {
  toolChoice: { name: "query_knowledge" },
});
```

> **使用边界与最佳实践**：
> - **多语言别名**：若目录名/文件名是英文（如 `region-a/`），而用户可能用其他语言提问，请在对应 `.md` 的 frontmatter `aliases` 或 `description` 中补充多语言名称/别名，确定性路由即可 0ms 精确命中。
> - **规模边界**：确定性路由（`id` / `group` / `title` / `aliases`）在内存内匹配，不会把 KB 列表塞进模型；可选的 LLM 兜底路由 `routerProvider` 仅在候选 KB 数 `<= 40` 时生效（超过 40 直接返回空）。
> - **职责划分**：`autoRoute` 负责“根据对话定位已知对象并隔离加载（含追问历史延续）”；若业务还需要“按多属性/条件从大量对象中筛选候选集”，建议额外挂载一个查询业务数据库/索引的独立 Tool，先筛选出目标 ID 再交由知识库加载详情。

### 4.x 可选外置语义扩展服务（`keyword-semantic-service`）vs 内置零服务模式

`ai-session` 主包始终保持 **0 运行时依赖、Node & Edge 兼容**。实例化 `AIClient` 时只要传入 `keywordExpand: { baseUrl }` 即自动开启外置语义服务（不传则 0 请求、0 开销；服务超时或宕机时严格 **fail-open** 回退到本地词法检索）。

#### 使用外置 Docker API vs 不使用

| 维度 | 不使用（纯内置 `ai-session`） | 使用 `keywordExpand: { baseUrl }` |
| :--- | :--- | :--- |
| SDK 依赖 / Edge 兼容 | 0 依赖 / 原生支持 | **0 依赖 / 原生支持**（仅用原生 `fetch`） |
| 运维与资源 | 无需额外容器 | 1 个纯 CPU Docker 容器（默认 ~241 MB 磁盘 / ~680 MiB 内存） |
| 精确词 / ID / 错误码 | 强（FTS5 / BM25 / n-gram） | 更强（保留原 query 词法路） |
| 近义词 / 跨语种触发 | 靠手写 `glossary` 或调 LLM `createQueryExpander` | **自动跨语种扩词**（`POST /v1/expand`，实测 `Expand P@5 = 0.900`） |
| 整句口语零词重合触发 | 容易漏触发（除非单文档用 `mode: "full"`） | **直接向量召回**（`POST /v1/kb/search`，仅对原始 query 执行防扩词误触） |
| KB 关键词自增长 | 手动维护 `aliases` / `glossary` | `pool="kb"` 写入时服务端**自动提取 `heading` / frontmatter `title`/`aliases`/`tags`/`keywords`** 入词库（`tag` 私有池默认跳过防串词） |
| 单次检索延迟 | `< 1–3 ms`（纯本地） | 约 `15–60 ms`（含 HTTP + CPU ONNX 推理；重复扩词命中 LRU 缓存） |
| 持续 API 费用 | 0（或 LLM 扩词按 Token 计费） | **0（自托管 CPU，数据不出内网）** |

#### 默认甜品区与推荐模型（服务端 `.env` 热切换）

- **默认推荐（甜品区）**：`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`（`fastembed` 原生 Q8 ONNX，384 维，241 MB，CPU p50 `~3.6 ms`），校准默认阈值：`DEFAULT_MIN_SCORE=0.55`、`vectorMinScore=0.3`。
- **纯 ONNX 语义上限**：`sentence-transformers/paraphrase-multilingual-mpnet-base-v2`（768 维，1.1 GB，CPU p50 `~9.7 ms`，建议 `DEFAULT_MIN_SCORE=0.62`）。
- **绝对效果天花板**：`BAAI/bge-m3`（`EMBED_BACKEND=sentence-transformers`，需 `uv sync --extra st`，适合有 GPU 或大内存多核机器）。
- **大词表极速短词粗筛**：`minishlab/potion-multilingual-128M`（256 维，CPU `~0.14 ms`，不建议单独做整句召回）。
- **极限小 VPS 备选**：`intfloat/multilingual-e5-small`（384 维，130 MB，建议 `DEFAULT_MIN_SCORE=0.85`）。

> **实践清单**：
> 1. 生产环境给服务端设置 `API_KEY`，并在 SDK 中传 `keywordExpand.apiKey`。
> 2. 保持 `autoIngest: false`（默认），优先依赖 `kb.upsert` / `kb.sync` 自动沉淀高质量 KB 关键词，避免用户随意输入污染共享词库。
> 3. `vectorSearch` 仅对**原始 query** 执行一次，扩词结果只增强本地 BM25/FTS，再做 RRF 融合。
> 4. 服务端切换 `MODEL_NAME` 后，调用 `POST /v1/terms/reindex` 重算旧模型词条；每条向量按 `(namespace, model_version)` 隔离，不会混算。
> 5. 独立服务仓库：`https://github.com/xzsean666/keyword-semantic-service`；如需单独使用不挂载 `AIClient`，可从 `ai-session` / `ai-session/core` 直接导入 `createRemoteKeywordExpander(config)`。

#### 其他项目通过 `docker-compose.yml` 从 GitHub 集成并内网访问

无需把 `keyword-semantic-service` 端口暴露到公网，直接作为 sidecar 服务放进你项目的 `docker-compose.yml`，通过 Docker 内部服务名（`http://keyword-semantic-service:8787`）互访：

```yaml
services:
  # 你的业务服务（已安装 ai-session）
  app:
    build: .
    depends_on:
      - keyword-semantic-service
    environment:
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      # 直接用 Docker 内网服务名访问（不暴露公网端口）
      - KEYWORD_API_URL=http://keyword-semantic-service:8787
      - KEYWORD_API_KEY=${KEYWORD_API_KEY:-}
    networks:
      - internal

  # 从 GitHub 直接拉取构建（也可以先 git clone 到本地后改成 build: ./keyword-semantic-service）
  keyword-semantic-service:
    build: https://github.com/xzsean666/keyword-semantic-service.git#main
    restart: unless-stopped
    environment:
      - API_KEY=${KEYWORD_API_KEY:-}
      - EMBED_BACKEND=fastembed
      - MODEL_NAME=sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2
      - DEFAULT_MIN_SCORE=0.55
      - AUTO_SEED_ON_START=true
    volumes:
      - ./data/keyword-service:/app/data
      - ./data/keyword-models:/app/.models
    # 不配置 ports，仅允许 Docker 内网访问
    networks:
      - internal

networks:
  internal:
```

业务代码中读取环境变量接入即可：

```ts
import { AIClient } from "ai-session";

const ai = new AIClient({
  provider: { apiKey: process.env.OPENAI_API_KEY!, model: "gpt-4o-mini" },
  ...(process.env.KEYWORD_API_URL
    ? {
        keywordExpand: {
          baseUrl: process.env.KEYWORD_API_URL, // http://keyword-semantic-service:8787
          apiKey: process.env.KEYWORD_API_KEY,
          namespace: "my-project",
        },
      }
    : {}),
});
```

启动与验证：

```bash
# 启动（首次启动会将 ~241MB 默认模型下载到 ./data/keyword-models，后续离线秒启）
docker compose up -d --build

# 从业务容器内部检查健康状态
docker compose exec app curl -sf http://keyword-semantic-service:8787/health
```

> **内网部署提示**：
> - 若生产服务器无法直连 HuggingFace，可在宿主提前下载模型放入 `./data/keyword-models` 目录，或在 `keyword-semantic-service` 的 `environment` 中按需设置 `HF_ENDPOINT`（镜像站），无需在构建期带入代理。
> - 如果希望构建完全锁定版本，建议先 `git clone https://github.com/xzsean666/keyword-semantic-service.git`（或作为 Git submodule）并改用固定 commit/tag，再把 `build:` 指向本地路径。
> - 即使 `keyword-semantic-service` 仍在启动或临时重启，`ai-session` 会自动 **fail-open** 回退到本地 BM25/FTS 检索，不会导致主服务报错。

---

## 5. 开发与文档同步约定

当你**修改或扩展本仓库的 SDK 源码**（新增/删除/重命名公共导出、配置字段、方法签名、默认值、存储表结构或行为变化）时，**必须在同一次变更中同步更新**：

1. [SKILL.md](SKILL.md)（本文件）— 场景模板、避坑清单与决策表
2. [AI_REFERENCE.md](AI_REFERENCE.md) — 精确类型签名、默认值与已移除别名表
3. 受影响的相关文档（按需）：[../../README.md](../../README.md)、[../../README.zh-CN.md](../../README.zh-CN.md)、[../cloudflare-workers.md](../cloudflare-workers.md)、[ARCHITECTURE.md](ARCHITECTURE.md)、[../../CHANGELOG.md](../../CHANGELOG.md)

变更完成后运行验证：`pnpm run typecheck && pnpm run build && pnpm test`。
