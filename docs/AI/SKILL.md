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
| 多实体 `.md` 目录（餐厅/产品，支持二级嵌套防串店） | `ai.knowledge.kb.registerGroups({ path, prefix, depth: 2, watch: true })` + `autoRoute: true` |
| 弱模型（如 30B 关思考）不用预注入稳调知识库 Tool | `ai.knowledge.createTool({ autoRoute: true })`（内置拒答自动重试 1 次；必查场景可传首轮 `toolChoice: { name: "query_knowledge" }`） |
| 全英文知识库 + 非英语提问一键配置 | `...createCrossLingualPreset({ provider, glossary })` |
| 跨会话记住用户偏好/事实（默认后台 `async` 稳存 + 多租户隔离） | `ai.session({ ..., memory: true \| string[] \| SessionMemoryOptions })` |
| 强模型想省掉后台提取调用（单次调用内联提取） | `memory: { enabled: true, extractMode: "inline" }` |
| 让模型自动调用本地函数 | `tools: [{ name, description, parameters, execute }]` + `session.chat(...)` |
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
4. **`chatStream()` / `stream()` 默认不自动执行工具循环**：默认只有 `session.chat()` 会在工具含 `execute` 函数时自动执行多轮（默认最多 `maxToolRounds: 5`）；流式场景如需“边吐字边执行工具”，请显式传 `autoExecuteTools: true` 并监听 `chunk.toolEvent`（`type: "call" | "result"`）。另外，多轮工具调用后续轮次失败时，默认 `persistToolsOnError: true` 会保留已执行工具记录以防副作用历史丢失（纯查询场景可设 `false` 回滚）。接入 MCP 可使用零依赖适配器 `fromMcpClient(mcpClient, { include, exclude, prefix, timeoutMs })`。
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
await session.chat("我喜欢不辣的拉面，常去大阪店");
await ai.flushMemory(); // 需要立刻查询记忆或退出进程前调用（closeAsync() 内部也会自动 flush）
```

### 4.7 工具调用（Tool / Function Calling）

```ts
const agent = ai.session({
  userId: "u1",
  sessionId: "agent_1",
  maxToolRounds: 5,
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
});

// chat() 自动完成：模型发起调用 → 执行 execute → 回传 role: "tool" → 返回最终答复
const reply = await agent.chat("东京今天天气怎么样？");
console.log(reply.content, reply.toolRounds);
```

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

### 4.12 多实体目录自动挂载 + 智能实体路由（如多餐厅 / 多产品 Markdown）

当目录下有很多结构相似的 `.md`（例如每家餐厅都有 `menu`、`phone`、`hours`），直接混在一个 KB 里会导致严重重叠误报。使用 `kb.registerGroups()` + `autoRoute` 可实现 3 行代码开箱即用、零串店隔离：

```ts
import { AIClient, createCrossLingualPreset } from "ai-session";

// 一键开启跨语言预设（知识库 + 持久记忆共享同一个 createQueryExpander）
const ai = new AIClient({
  provider,
  ...createCrossLingualPreset({
    provider: fastProvider, // 可复用同一个 provider（reasoning: false）
    glossary: { "返金": ["refund", "return policy"], "メニュー": ["menu"] },
  }),
});

// 自动发现子目录和/或独立 .md 文件，每个实体挂载为独立物理隔离 KB
// 自动读取 frontmatter（title / description / aliases）或首行 # 标题；watch: true 支持热增删改
await ai.knowledge.kb.registerGroups({
  path: "./data/restaurants",
  prefix: "rest-",
  layout: "auto", // "auto" | "subdirs" | "files"
  depth: 2, // 支持二级嵌套如 tokyo/sushi-zen/ 或 osaka/sushi-zen/（自动写入 [group: tokyo]）
  watch: true,
});

// 方式 A：预注入 + 自动路由（1 次主模型调用，100% 不漏查、0 串店）
const session = ai.session({
  userId: "u1",
  sessionId: "s1",
  system: "Always answer in the user's current language.",
  knowledge: {
    autoRoute: true, // 也可传 { maxKbs: 2, routerProvider: fastProvider, fallbackToAll: false }
  },
});

// 方式 B：弱模型稳定 Tool 调用（推荐不用预注入：隐藏大 enum + 工具内自动路由 + 强描述引导 + 拒答自动重试 1 次）
const smartTool = ai.knowledge.createTool({
  name: "query_knowledge",
  autoRoute: { maxKbs: 2 }, // 有同名连锁分店时建议 maxKbs: 2，避免只猜错一家
});
const toolSession = ai.session({
  userId: "u1",
  sessionId: "s2",
  system: "Always answer in the user's current language.",
  tools: [smartTool],
});
// 未传 toolChoice 时遇拒答自动重试 1 次；必查场景也可显式强制首轮，第 2 轮自动切回 "auto" 防死循环
await toolSession.chat("tokyo sushi zen phone?", {
  toolChoice: { name: "query_knowledge" },
});
```

> **多语言别名提示**：如果文件夹名是英文（如 `tokyo/`、`osaka/`），而用户会用中文/日文提问，请在对应 `.md` 的 frontmatter `aliases` 或 `description` 中补上中文/日文城市名和店名（如 `aliases: [寿司禅, すし禅, 东京寿司禅]`），即可 0ms 精确锁店。

---

## 5. 开发与文档同步约定

当你**修改或扩展本仓库的 SDK 源码**（新增/删除/重命名公共导出、配置字段、方法签名、默认值、存储表结构或行为变化）时，**必须在同一次变更中同步更新**：

1. [SKILL.md](SKILL.md)（本文件）— 场景模板、避坑清单与决策表
2. [AI_REFERENCE.md](AI_REFERENCE.md) — 精确类型签名、默认值与已移除别名表
3. 受影响的相关文档（按需）：[../../README.md](../../README.md)、[../../README.zh-CN.md](../../README.zh-CN.md)、[../cloudflare-workers.md](../cloudflare-workers.md)、[ARCHITECTURE.md](ARCHITECTURE.md)、[../../CHANGELOG.md](../../CHANGELOG.md)

变更完成后运行验证：`pnpm run typecheck && pnpm run build && pnpm test`。
