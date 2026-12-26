# AI Session SDK (Node.js / TypeScript)

[English](README.md) | [简体中文](README.zh-CN.md)

A lightweight, zero-dependency Node.js/TypeScript SDK for persistent AI sessions with multi-provider support, session pinning, cross-session memory, tool calling, and automatic context window compaction.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-green.svg)](https://nodejs.org/)

---

## Features

- **Multi-Provider Support**: Built-in adapters for OpenAI (and OpenAI-compatible services like NVIDIA NIM, OpenRouter, vLLM, LiteLLM, Ollama, DeepSeek), Anthropic Claude, and Google Gemini — with full `Usage` breakdown (`cachedTokens`, `cacheCreationTokens`, `reasoningTokens`) and opt-in `cacheControl` prompt-cache breakpoints.
- **Session Pinning & Load Balancing**: Multi-URL and multi-Key pools with Round-Robin, Weighted, Random, and Priority routing, plus **Session Pinning (Sticky Session)** to maximize LLM KV / Prefix Cache hit rates with automatic failover and re-pinning.
- **Default SQLite Persistence**: Uses Node.js native `node:sqlite` (Node >= 22.5) with zero external runtime dependencies, WAL mode, dedicated `version` column CAS, cascading foreign keys, normalized `ai_session_messages`, external-content FTS5 + triggers (optional `trigram` tokenizer), and maintenance helpers (`checkpoint`, `optimize`, `vacuum`, `pruneInactiveSessions`).
- **Dual-Pool Knowledge Base (`.kb` & `.tag`)**: Physically isolated application KBs (`ai_kb_*`) and multi-tenant scoped-tag KBs (`ai_tag_kb_*`) via `client.knowledge` and `SessionOptions.knowledge`, with heading chunking, code skeleton extraction, incremental SQLite sync, and FTS5 BM25 RAG retrieval.
- **Persistent Cross-Session Memory (Scoped Tags)**: Opt-in `memory` flag with zero-leak inline extraction (`MemoryStreamFilter`), dual-index RRF retrieval (keyword inverted index + FTS5 BM25), kind-tiered Ebbinghaus decay, `readTags`/`writeTags` isolation (`allowSharedWrite: false` default), and OWASP ASI06 container-tag escaping.
- **Cross-Provider Tool / Function Calling & Universal MCP Registry**: Unified `tools`, `toolChoice`, `toolCalls`, `role: "tool"`, and `stopReason` across OpenAI, Anthropic, and Gemini — with parallel order-preserving tool execution (`parallelToolCalls`), abortable `toolTimeoutMs`, bounded multi-round auto-execution in `chat()`, opt-in streaming tool loops (`autoExecuteTools: true`), client-wide `client.tools` (`ToolRegistry`), zero-dependency `createHttpMcpClient()` (universal Streamable HTTP MCP), `fromMcpClient()`, and Node-only `createStdioMcpClient()`.
- **Structured JSON Output (`chatJson`)**: Native `responseFormat` (`json_schema` / `json_object` on OpenAI-compatible providers, sanitized `responseSchema` with `$ref` expansion on Gemini), tolerant JSON parsing, optional runtime validation (Zod/Valibot compatible), non-polluting ephemeral instructions/retries, and automatic rollback on failure.
- **Automatic Context Compaction**: Incremental cursor-based summarization with dynamic `usage.promptTokens` EMA calibration, historical image trimming (`keepRecentImageMessages`), and full protection of `assistant(toolCalls)` / `role: "tool"` pairs.
- **Pluggable Storage & Pure Core Bundle**: Built-in `SQLiteStorage`, `MemoryStorage`, `CachedStorage`, `RedisStorage`, `D1Storage`, `D1MemoryStorage`, and `PostgresStorage` (normalized `*_messages` + `version` column across SQLite, D1, and Postgres), plus a truly zero-Node-import `ai-session/core` entrypoint (including `Session`, `MemoryManager`, `KnowledgeService`, and `D1MemoryStorage`).

---

## Installation

```bash
pnpm add git+https://github.com/xzsean666/AI-Session-NodeJS.git
```

Requirements:
- Node.js >= 20.0.0 (Node >= 22.5.0 required for default native `node:sqlite` persistence; older Node / Edge runtimes can use `ai-session/core` or inject a custom `IStorage`).
- Cloudflare Workers: see [docs/cloudflare-workers.md](docs/cloudflare-workers.md).

---

## Quickstart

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
  system: "You are a helpful coding assistant.",
});

const reply = await session.chat("Hello! What is Node.js?");
console.log(reply.content);

const history = await session.getHistory();
console.log("Total messages:", history.length);
```

---

## Dual-Pool Knowledge Base (App KBs & Scoped User Tags)

```ts
// Register application-level named KB (isolated in `ai_kb_*`)
await ai.knowledge.kb.register({
  id: "project",
  description: "Architecture and product docs",
  path: "./docs",
  mode: "rag", // "rag" | "skeleton" | "full"
});

// Store per-user / shared scoped-tag knowledge (isolated in `ai_tag_kb_*`)
ai.knowledge.tag.upsert({
  userId: "dev_user",
  tags: ["notes"], // resolves to user:dev_user:notes
  docId: "runbook",
  content: "# Notes\nRun full checks before release.",
});

const session = ai.session({
  userId: "dev_user",
  sessionId: "project_qna",
  system: "You are an expert architect for this project.",
  knowledge: {
    kbs: ["project"],
    readTags: ["notes"],
    maxTokens: 2000,
  },
});

const answer = await session.chat("What is the refund policy for VIP orders?");
console.log(answer.content);

// Reuse knowledge & memory outside Session (generic external/agent loops)
const ctx = await ai.buildExternalContext({
  userId: "dev_user",
  query: "What checks run before release?",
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

## Streaming

```ts
const stream = await session.stream("Write a haiku about TypeScript.");

for await (const chunk of stream) {
  if (chunk.delta) process.stdout.write(chunk.delta);
}
```

`SessionStream` also provides `.text()`, `.reasoning()`, `.finalResult()`, `.onText()`, `.onReasoning()`, `.onFinish()`, `.toReadableStream("text" | "sse")` (with upstream cancellation propagation), and `.pipeToResponse(res, { format: "text" | "sse" })`.

---

## Providers & Reasoning Control

Supports `"openai"` (and compatible gateways like NVIDIA NIM, OpenRouter, DeepSeek, vLLM, Ollama, LiteLLM), `"anthropic"`, and `"gemini"`.

Control reasoning/thinking at the client, provider, session, or per-call level:

```ts
const ai = new AIClient({
  provider: { protocol: "openai", baseUrl: "...", apiKey: "...", model: "..." },
  reasoning: false, // false | "none" | true | "low" | "medium" | "high" | { enabled, effort, budgetTokens }
});

const session = ai.session({ userId: "u1", sessionId: "s1" });
const fast = await session.chat("Reply PONG");
const deep = await session.chat("Solve 17 * 19", { reasoning: true });
```

---

## Load Balancing & Session Pinning

Pin each `sessionId` to a dedicated healthy endpoint to maximize KV / Prefix Cache hit rates, with automatic failover and re-pinning on `429`, `5xx`, network failures, or `401/403` when alternate API keys are configured:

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
const res = await session.chat("Hello!");
console.log(res.target?.baseUrl, session.getPinnedTargetInfo());
```

---

## Tool / Function Calling

Attach `tools` with optional `execute` handlers to a `Session` or a single call. Tool wire formats are translated automatically across OpenAI, Anthropic, and Gemini, and `chatStream()` assembles streaming tool-call deltas into `chunk.toolCalls` on completion:

```ts
const session = ai.session({
  userId: "u1",
  sessionId: "agent-1",
  tools: [
    {
      name: "get_weather",
      description: "Get weather for a city",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      execute: async ({ city }) => ({ city, tempC: 22, condition: "sunny" }),
    },
  ],
});

const reply = await session.chat("What is the weather in Tokyo?");
console.log(reply.content, reply.toolRounds);
```

For multi-session or multi-project reuse, register local tools and any remote Streamable HTTP MCP server (or custom `McpLikeClient` / Node-only `createStdioMcpClient()`) once on `AIClient.tools`:

```ts
const ai = new AIClient({
  provider: { protocol: "openai", baseUrl: "...", apiKey: "...", model: "..." },
  tools: [myLocalTool],
  mcp: [
    {
      id: "remote-mcp",
      url: "https://example.com/mcp",
      apiKey: process.env.MCP_API_KEY,
      // apiKeyHeader: "X-API-Key", // defaults to Authorization: Bearer <apiKey>
    },
  ],
  // mcpInitPolicy: "warn", // optional graceful degradation (default: "throw")
});
```

Optional on-demand web search (`webagent-kit`, Node.js only — zero MCP dependency, pulls only `webagent-kit` + `zod` when installed):

```ts
// pnpm add git+https://github.com/xzsean666/webagent-kit.git#<commit-hash>
import { attachWebAgentTools } from "ai-session/tools/webagent";

await attachWebAgentTools(ai, {
  restrictFetchToSearchResults: true,
  knowledgeCache: true, // optional: caches ok===true results & sources
});
```

---

## Structured JSON Output (`chatJson`)

JSON instructions and failed retry turns stay ephemeral so persisted conversation history remains clean (and rolls back completely if all attempts fail):

```ts
const res = await session.chatJson<{ name: string; score: number }>(
  "Extract user name and score from: Alice got 95.",
  {
    schema: {
      type: "object",
      properties: { name: { type: "string" }, score: { type: "number" } },
      required: ["name", "score"],
    },
    maxParseRetries: 1,
  }
);
console.log(res.data);
```

---

## Persistent Cross-Session Memory

```ts
const s1 = ai.session({
  userId: "u1",
  sessionId: "s1",
  memory: {
    readTags: ["shared:company-sop", "coding"],
    writeTags: ["coding"], // shared writes blocked unless allowSharedWrite: true
  },
});

await s1.chat("I prefer TypeScript strict mode and dark theme.");
const recalled = await s1.recall("dark theme");
console.log(await ai.memory.getStats("user:u1"));
```

See [examples/persistent-memory.ts](examples/persistent-memory.ts) for full lifecycle and governance examples.

---

## Automatic Context Compaction

```ts
const ai = new AIClient({
  provider: { /* ... */ },
  contextOptions: {
    maxContextTokens: 4096,
    compactThresholdRatio: 0.75,
    keepRecentMessages: 4,
    autoCompact: true,
  },
});
```

Compaction runs incrementally using `compactedMessageCount` / `lastCompactedMessageId`, preserves full `session.getHistory()`, includes tool-call metadata in summaries, and never splits multi-round tool-call / tool-result sequences.

---

## Storage Adapters & Observability

In addition to `SQLiteStorage` and `MemoryStorage`, zero-dependency duck-typed adapters are included:

```ts
import { RedisStorage, D1Storage, PostgresStorage } from "ai-session";

// Redis (ioredis or node-redis v4+; auto-detects TTL syntax or pass flavor: "node-redis" | "ioredis")
const redisStorage = new RedisStorage(redisClient, { prefix: "app", ttlSeconds: 86400 });

// Cloudflare D1
const d1Storage = new D1Storage(env.DB);
await d1Storage.init();

// PostgreSQL (pg.Pool)
const pgStorage = new PostgresStorage(pgPool);
await pgStorage.init();
```

Observability hooks (`onRequestStart`, `onRequestEnd`, `onRequestError`, `onRetry`, `onFailover`, `onCacheHit`, `onCompact`, `onToolCall`), optional `logger`, and `ai.getHealth()` are built in. `ResponseCache` hashes requests with pure-JS SHA-256 and sets top-level `cached: true` on cache hits.

---

## Pure Runtime-Agnostic Entrypoint (`ai-session/core`)

`ai-session/core` compiles with **zero Node.js built-in imports** (`node:sqlite`, `node:fs`, `node:module`, `node:path`, `node:crypto`), and includes `Session`:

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

## Error Handling

Typed errors: `AISessionError`, `StorageError`, `SessionNotFoundError`, `ProviderError`, `AuthenticationError`, `RateLimitError`, `InvalidRequestError`, and `CompactError`.

---

## AI-Friendly Documentation

- **[docs/AI/SKILL.md](docs/AI/SKILL.md)**: End-to-end SDK usage skill guide with decision table, DO/DON'T pitfalls, and copy-paste recipes (readable by both AI agents and humans).
- **[docs/AI/AI_REFERENCE.md](docs/AI/AI_REFERENCE.md)**: Dense, machine-friendly API reference (entrypoints, exact types, defaults, SQLite tables, and removed legacy aliases).
- **[AGENTS.md](AGENTS.md)**: Entry point and mandatory docs-sync rules for AI coding agents.
- **[llms.txt](llms.txt)**: Compact index for LLM discovery tools.

---

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## License

MIT
