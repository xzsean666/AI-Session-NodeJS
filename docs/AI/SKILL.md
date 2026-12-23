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
        ├── 知识库 RAG：双池知识库（`client.knowledge.kb` + `client.knowledge.tag`）与 `SessionOptions.knowledge`，支持 Markdown 分块、代码骨架、FTS5
        ├── 持久记忆：memory 选项（Scoped Tags 隔离 + 隐藏内联提取 + RRF 双索引召回）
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
| 挂载本地文档目录做 RAG | `ai.knowledge.kb.register({ kbId: "docs", path: "./docs" })` + `knowledge: { kbs: ["docs"] }`（Node 环境） |
| 在 Worker / 无盘环境做 RAG | `knowledge.kb.register({ kbId: "docs", files: { "a.md": "..." } })` 或 `content: "..."` |
| 跨会话记住用户偏好/事实（支持多租户共享与隔离） | `ai.session({ ..., memory: true \| string[] \| SessionMemoryOptions })` |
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
7. **`inline` 记忆模式下不要依赖响应缓存**：SDK 会在 `inline` 记忆请求上自动强制 `noCache: true` 以避免缓存旧的隐藏提取块。
8. **`chatJson()` 不要把 Schema 拼接到 user 消息文本里**：把 Schema 传给 `options.schema`，SDK 会自动转换为原生 `responseFormat`（OpenAI 兼容 `json_schema` / Gemini `responseSchema`）并作为临时指令注入，失败时自动回滚，保证持久化历史干净。支持 `schemaName`、`strict`（默认 `false`）与 `structuredOutput: "auto" | "none"`。
9. **在 `ai-session/core` 中使用知识库与记忆编排**：`core` 已直接导出 `KnowledgeService`、`InMemoryKnowledgeStore`、`IKnowledgeStore` 以及零 `node:*` 依赖的 `MemoryManager`；如需本地目录同步或 `mirrorDir` 落盘，请在 Node 入口 `"ai-session"` 使用或显式调用 `KnowledgeService.registerFsAdapter()` / `MemoryManager.registerFsMirrorAdapter()`。
10. **排查 `reasoning` 内容**：`OpenAICompatibleProvider.chat()` 不会在 `content` 为空时把 `reasoning_content` 拷贝进 `content`；请单独读取 `result.reasoning`。
11. **多实例并发写冲突**：同进程多个 `Session` 实例共享同一 `storage` 时会自动通过 WeakMap 键控锁串行化并按版本刷新；跨进程/多副本并发修改同一会话时，内置存储适配器通过 `compareAndSwapSession` 抛出 `ConflictError`（并自动丢弃本地过期缓存，下次调用重新加载最新状态）。
12. **长会话注意调大 `maxContextTokens`**：默认 `4096` 偏小，使用 128k–200k 上下文模型时建议在 `contextOptions.maxContextTokens` 中显式调大。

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

## 5. 开发与文档同步约定

当你**修改或扩展本仓库的 SDK 源码**（新增/删除/重命名公共导出、配置字段、方法签名、默认值、存储表结构或行为变化）时，**必须在同一次变更中同步更新**：

1. [SKILL.md](SKILL.md)（本文件）— 场景模板、避坑清单与决策表
2. [AI_REFERENCE.md](AI_REFERENCE.md) — 精确类型签名、默认值与已移除别名表
3. 受影响的相关文档（按需）：[../../README.md](../../README.md)、[../../README.zh-CN.md](../../README.zh-CN.md)、[../cloudflare-workers.md](../cloudflare-workers.md)、[ARCHITECTURE.md](ARCHITECTURE.md)、[../../CHANGELOG.md](../../CHANGELOG.md)

变更完成后运行验证：`pnpm run typecheck && pnpm run build && pnpm test`。
