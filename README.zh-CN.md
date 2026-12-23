# AI Session SDK (Node.js / TypeScript)

[English](README.md) | [简体中文](README.zh-CN.md)

一个轻量、零运行时依赖的 Node.js / TypeScript AI 会话 SDK，提供多模型协议适配、负载均衡与会话锁定、本地 SQLite 持久化、FTS5 知识库 RAG、跨会话持久记忆、工具调用与自动上下文压缩。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-green.svg)](https://nodejs.org/)

---

## 核心特性

- **多 Provider 协议支持**：内置 OpenAI（兼容 NVIDIA NIM、OpenRouter、vLLM、LiteLLM、Ollama、DeepSeek 等）、Anthropic Claude 与 Google Gemini 适配器。
- **负载均衡与会话锁定（Session Pinning）**：支持多 API URL / 多 Key 连接池（Round-Robin、Weighted、Random、Priority），并将 `sessionId` 亲和锁定到固定健康节点以最大化 LLM KV / Prefix Cache 命中率；遇到 429 / 5xx / 网络异常或有备用 Key 的 401/403 时自动故障转移并重绑。
- **默认零依赖 SQLite 持久化**：基于 Node.js 原生 `node:sqlite`（Node >= 22.5），默认启用 WAL 模式、预编译语句缓存与批量写入事务。
- **Markdown 与代码知识库 RAG**：直接向 `system` 传入 `{ path: "./docs" }`，支持标题分块、目录生成、增量同步与 FTS5 全文检索。
- **跨会话持久记忆（Scoped Tags）**：支持 `MemoryStreamFilter` 零泄漏内联提取、关键词倒排 + FTS5 BM25 双索引 RRF 融合检索、分层 Ebbinghaus 遗忘曲线、`readTags`/`writeTags` 读写隔离（默认 `allowSharedWrite: false`）与 OWASP ASI06 容器标签逃逸防护。
- **跨 Provider 工具调用**：统一 OpenAI / Anthropic / Gemini 的 `tools`、`toolChoice`、`toolCalls`、`role: "tool"` 与 `stopReason`；`chat()` 支持有界多轮自动执行，`chatStream()` 支持流式 Tool Call Delta 增量拼装。
- **结构化 JSON 输出（`chatJson`）**：支持宽容 JSON 提取、运行时校验（兼容 Zod/Valibot）、无污染临时 Schema 指令与失败自动回滚。
- **自动上下文压缩**：基于游标的增量摘要，完整保留多轮工具调用配对边界，不切断 `assistant(toolCalls)` / `role: "tool"` 序列。
- **可插拔存储与纯净 Edge 入口**：内置 `SQLiteStorage`、`MemoryStorage`、`CachedStorage`、`RedisStorage`、`D1Storage` 与 `PostgresStorage`；`ai-session/core` 零 Node 内置依赖，现已直接导出 `Session`。

---

## 安装

```bash
pnpm add git+https://github.com/xzsean666/AI-Session-NodeJS.git
```

环境要求：
- Node.js >= 20.0.0（默认原生 `node:sqlite` 持久化需 Node >= 22.5.0；更低版本或 Edge 运行时可使用 `ai-session/core` 或注入自定义 `IStorage`）。
- Cloudflare Workers 部署请参阅 [docs/cloudflare-workers.md](docs/cloudflare-workers.md)。

---

## 快速开始

```ts
import { AIClient } from "ai-session";

const ai = new AIClient({
  provider: {
    protocol: "openai",
    baseUrl: process.env.AI_BASE_URL || "https://api.openai.com/v1",
    apiKey: process.env.AI_API_KEY,
    model: process.env.AI_MODEL || "gpt-4o",
  },
});

const session = ai.session({
  userId: "user_1001",
  sessionId: "session_abc",
  system: "你是一个简洁可靠的编程助手。",
});

const reply = await session.chat("你好，介绍一下 Node.js。");
console.log(reply.content);

const history = await session.getHistory();
console.log("历史消息数:", history.length);
```

---

## 双池知识库（应用知识库 & 租户 Tag 知识库）

```ts
// 注册应用级命名知识库（物理隔离于 `ai_kb_*`）
await ai.knowledge.kb.register({
  id: "project",
  description: "项目架构与产品文档",
  path: "./docs",
  mode: "rag", // "rag" | "skeleton" | "full"
});

// 写入用户私有 / 组织共享 Tag 知识库（物理隔离于 `ai_tag_kb_*`）
ai.knowledge.tag.upsert({
  userId: "dev_user",
  tags: ["notes"], // 自动解析为 user:dev_user:notes
  docId: "runbook",
  content: "# 备忘\n发布前运行全量测试。",
});

const session = ai.session({
  userId: "dev_user",
  sessionId: "project_qna",
  system: "你是本项目的架构专家。",
  knowledge: {
    kbs: ["project"],
    readTags: ["notes"],
    maxTokens: 2000,
  },
});

const answer = await session.chat("VIP 订单的退款政策是什么？");
console.log(answer.content);

// 脱离 Session 独立调用（适合任意外部模型 / 实时会话 / 第三方 Agent）
const ctx = await ai.buildExternalContext({
  userId: "dev_user",
  query: "发布前需要注意什么？",
  knowledge: { kbs: ["project"], readTags: ["notes"], maxTokens: 1500 },
  memory: { readTags: ["default"], maxTokens: 400 },
});
const kbTool = ai.knowledge.createTool({
  kbs: ["project"],
  userId: "dev_user",
  readTags: ["notes"],
});
```

---

## 流式输出

```ts
const stream = await session.stream("用 TypeScript 写一首俳句。");

for await (const chunk of stream) {
  if (chunk.delta) process.stdout.write(chunk.delta);
}
```

`SessionStream` 同时提供 `.text()`、`.reasoning()`、`.finalResult()`、`.onText()`、`.onReasoning()`、`.onFinish()`、`.toReadableStream("text" | "sse")`（支持上游取消传播）以及 `.pipeToResponse(res, { format: "text" | "sse" })`。

---

## 负载均衡与会话锁定

开启 `sessionAffinity: true` 后，同一 `sessionId` 会持续锁定至同一健康节点，提升服务端 Prefix / KV Cache 命中率；故障时自动切换并平滑重绑：

```ts
const ai = new AIClient({
  sessionAffinity: true,
  provider: {
    protocol: "openai",
    model: "deepseek-chat",
    baseUrls: [
      "https://node-1.gpu-cluster.internal/v1",
      "https://node-2.gpu-cluster.internal/v1",
    ],
    apiKey: process.env.API_KEY,
    loadBalance: {
      strategy: "round-robin", // "round-robin" | "weighted" | "random" | "priority"
      cooldownMs: 30000,
      repinOnFailover: true,
    },
  },
});

const session = ai.session({ userId: "u1", sessionId: "sess-1" });
const res = await session.chat("你好！");
console.log("响应节点:", res.target?.baseUrl, session.getPinnedTargetInfo());
```

---

## 工具调用与结构化 JSON 输出

```ts
const session = ai.session({
  userId: "u1",
  sessionId: "agent-1",
  tools: [
    {
      name: "get_weather",
      description: "查询城市天气",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      execute: async ({ city }) => ({ city, tempC: 22, condition: "sunny" }),
    },
  ],
});

const reply = await session.chat("东京天气怎么样？");
console.log(reply.content, reply.toolRounds);

// chatJson：Schema 提示与失败重试不会污染持久化历史，全部失败会自动回滚
const jsonRes = await session.chatJson<{ name: string; score: number }>(
  "从 'Alice got 95' 提取姓名和分数。",
  {
    schema: {
      type: "object",
      properties: { name: { type: "string" }, score: { type: "number" } },
      required: ["name", "score"],
    },
    maxParseRetries: 1,
  }
);
console.log(jsonRes.data);
```

---

## 跨会话持久记忆

```ts
const s1 = ai.session({
  userId: "u1",
  sessionId: "s1",
  memory: {
    readTags: ["shared:company-sop", "coding"],
    writeTags: ["coding"], // 默认禁止写入 shared:*，除非显式 allowSharedWrite: true
  },
});

await s1.chat("我偏好 TypeScript 严格模式和深色主题。");
const recalled = await s1.recall("深色主题");
console.log(await ai.memory.getStats("user:u1"));
```

完整示例见 [examples/persistent-memory.ts](examples/persistent-memory.ts)。

---

## 存储适配器、可观测性与 `ai-session/core`

```ts
import { RedisStorage, D1Storage, PostgresStorage } from "ai-session";

// Redis（兼容 ioredis 与 node-redis v4+，自动探测或显式指定 flavor）
const redisStorage = new RedisStorage(redisClient, { prefix: "app", ttlSeconds: 86400 });

// Cloudflare D1
const d1Storage = new D1Storage(env.DB);
await d1Storage.init();

// PostgreSQL (pg.Pool)
const pgStorage = new PostgresStorage(pgPool);
await pgStorage.init();
```

内置生命周期 hooks（`onRequestStart`、`onRequestEnd`、`onRequestError`、`onRetry`、`onFailover`、`onCacheHit`、`onCompact`、`onToolCall`）、可选 `logger` 与 `ai.getHealth()` 健康检查；`ResponseCache` 使用纯 JS SHA-256，命中缓存时返回顶层 `cached: true`。

Edge / Worker 环境可直接导入 **零 Node 内置依赖** 的 `ai-session/core`（含 `Session`）：

```ts
import {
  Session,
  MemoryStorage,
  LoadBalancedProvider,
  ContextManager,
  ResponseCache,
} from "ai-session/core";
```

---

## 性能与高并发设计

- **毫秒级故障转移**：`LoadBalancedProvider` 与单节点重试解耦，429/5xx 直接切换备用节点。
- **高性能 SQLite**：WAL、`synchronous = NORMAL`、预编译语句复用与 `BEGIN IMMEDIATE` 批量事务写入。
- **零分配 Token 估算与 `WeakMap` 缓存**：单趟 `charCodeAt` 扫描 + 消息级 `WeakMap` 缓存，显著降低长会话 GC 抖动与计算开销。
- **流式解析优化**：SSE 游标切片解析与 `MemoryStreamFilter` 索引缓冲状态机。

---

## AI 友好文档

- **[docs/AI/SKILL.md](docs/AI/SKILL.md)**：完整的 SDK 使用 Skill 指南（含场景决策表、避坑清单与可复制模板，AI 与人类皆可轻松阅读）。
- **[docs/AI/AI_REFERENCE.md](docs/AI/AI_REFERENCE.md)**：专门面向 AI 的高密度 API 速查（入口导出、精确类型签名、默认值、SQLite 表结构与已移除旧别名）。
- **[AGENTS.md](AGENTS.md)**：AI 代理入口与强制文档同步规则（代码变更时同步更新 AI 文档）。
- **[llms.txt](llms.txt)**：精简索引，便于 AI 工具自动发现文档与示例。
- **[docs/cloudflare-workers.md](docs/cloudflare-workers.md)**：Cloudflare Workers / Edge 部署指南。

---

## 开发与验证

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## 许可证

MIT
