# `ai-session` AI Reference (Machine-Friendly SDK Specification)

> Purpose: Single-read, dense, zero-fluff API specification for AI coding agents consuming `ai-session` / `ai-session/core`.
> Source of truth: `src/index.ts`, `src/core.ts`, `src/types/*.ts`.
> Human-oriented guide & recipes: [SKILL.md](SKILL.md).
> Last synced: `v1.0.0` (2026-12-23).

---

## 1. Entrypoints & Runtime Guarantees

| Entrypoint | Source | Node Built-ins | Key Exports |
| --- | --- | --- | --- |
| `ai-session` | `src/index.ts` | `node:sqlite`, `node:fs`, `node:path`, `node:module`, `node:crypto`, `node:child_process` | Everything below + `AIClient`, `SQLiteStorage`, `SQLiteKnowledgeStore`, `SQLiteExternalCacheStore`, `SQLiteMemoryStorage`, `nodeKnowledgeFsAdapter`, `nodeMemoryFsMirrorAdapter` (auto-registers both Node FS adapters), `createStdioMcpClient` |
| `ai-session/core` | `src/core.ts` | **NONE** | `VERSION`, all types/errors (incl. `types/knowledge`, `types/external-cache`), `MemoryStorage`, `CachedStorage`, `RedisStorage`, `D1Storage`, `D1MemoryStorage`, `D1KnowledgeStore`, `PostgresStorage`, `PostgresMemoryStorage`, `PostgresKnowledgeStore`, `IAsyncKnowledgeStore`, `InMemoryMemoryStorage`, `InMemoryKnowledgeStore`, `InMemoryExternalCacheStore`, `IExternalCacheStore`, `IKnowledgeStore`, `KnowledgeService`, `ExternalCacheService`, `MemoryManager` + `computeMemoryContentHash` + `MemoryFsMirrorAdapter` type + pure memory modules (`tag-utils`, `memory-stream-filter`, `memory-extractor`, `memory-retriever`), pure knowledge helpers (`chunkMarkdown`, `extractMarkdownTOC`, `extractCodeSkeleton`, `query-utils`, `external-cache-utils`, `external-cache-extractor`), all providers (`OpenAICompatibleProvider` incl. `apiMode: "responses"`, `AnthropicProvider`, `GeminiProvider`, `LoadBalancedProvider`, `normalizeEndpointTargets`) + multimodal helpers (`parseDataUrl`, `bytesToBase64`, `createImagePart`, `createDocumentPart`, `createAudioPart`), zero-dependency MCP adapter & registry (`fromMcpClient`, `createHttpMcpClient`, `ToolRegistry`, `mergeToolSpecs`), `ResponseCache` + `CachedProvider`, `ContextManager` + `pruneHistoricalImages` + `defaultTokenEstimator` + `summarizeConversation`, `Session`, `session-helpers`, `SessionStream` |
| `ai-session/tools/webagent` | `src/tools/webagent.ts` | Node-only (dynamic `import("webagent-kit")`) | Optional in-process `webagent-kit` adapter (zero hard dependency, zero `@modelcontextprotocol/sdk`): `createWebAgentTools(options?)`, `attachWebAgentTools(target, options?)`, structural types (`WebAgentClientLike`, `WebAgentClientConfigLike`, `WebAgentToolsOptions`, `WebAgentToolsHandle`, `WebAgentRegistryTarget`). Defaults to `idleTimeoutSeconds: 0` (always-warm) and `enrichTopResults: 2`; supports `prewarm: true` / `handle.warmup()`. Enforces `ok === true` cache guard, extracts `sources`/`summary`, hydrates bounded `seenUrls` on exact cache hits, and binds `close()` only when owning the client |

Constraints:
- `engines.node`: `>=20.0.0`
- Native `node:sqlite` (`SQLiteStorage`, `SQLiteKnowledgeStore`, `SQLiteMemoryStorage`): requires **Node >= 22.5.0**.
- Zero runtime dependencies.
- `AIClient` logs a warning (`logger.warn`) and falls back to `MemoryStorage` / `InMemoryKnowledgeStore` / `InMemoryMemoryStorage` if `SQLiteStorage` initialization fails (e.g. Edge runtimes).
- npm package excludes `dist/**/*.map` (`"files": ["dist", "!dist/**/*.map"]`) to keep install size minimal.
- `ai-session/core` does **not** export `AIClient`, `SQLiteStorage`, `SQLiteKnowledgeStore`, `SQLiteMemoryStorage`, `nodeKnowledgeFsAdapter`, `nodeMemoryFsMirrorAdapter`, or `createStdioMcpClient`.

---

## 2. Removed Legacy Aliases (Do NOT Emit)

| Removed | Replacement |
| --- | --- |
| `ProviderConfig.endpoints` | `ProviderConfig.targets` (`EndpointTarget[]`) |
| `EndpointTarget.url` | `EndpointTarget.baseUrl` |
| `LoadBalanceOptions.pinSession` | `LoadBalanceOptions.sessionAffinity` |
| `SessionOptions.systemContext` | `SessionOptions.system` (`SessionData.systemContext` remains the persisted field) |
| `system: KnowledgeConfig` / `KnowledgeManager` / `Session.registerKnowledgeFactory` | Pure string `system` + `SessionOptions.knowledge` + `client.knowledge` (`KnowledgeService` with `.kb` and `.tag` pools) |
| `session.getKnowledgeManager()` / `session.syncKnowledge()` | `session.getKnowledgeService()` / `client.knowledge.kb.sync(kbId)` |
| Legacy `SQLiteStorage` knowledge methods (`saveFileMeta`, `searchChunks`, `ai_knowledge_*`) | Dedicated `SQLiteKnowledgeStore` (`ai_kb_*` and `ai_tag_kb_*`) |
| `PRAGMA user_version` mirroring | `ai_schema_migrations` table (`session_storage` / `knowledge_storage` / `persistent_memory`) |
| Copying `reasoning_content` into `content` in OpenAI `chat()` | Read `result.reasoning` separately |

---

## 3. Core Classes & Exact Signatures

### 3.1 `AIClient` (`src/client/ai-client.ts`)

```ts
interface AIClientOptions {
  provider: ProviderConfig | LoadBalancedProviderOptions | IProvider;
  storage?: IStorage;                      // default: SQLiteStorage (fallback MemoryStorage)
  dbPath?: string;                         // default: "./data/ai-session.db"
  cache?: boolean | ResponseCacheOptions | ResponseCache;
  storageCache?: boolean | StorageCacheOptions; // default: false
  contextBuilder?: SessionContextBuilder;  // default: new ContextManager(contextOptions)
  contextOptions?: ContextManagerOptions;
  sessionAffinity?: boolean;               // enables LoadBalancedProvider + session pinning
  maxPinnedSessions?: number;              // default: 10000
  reasoning?: ReasoningSetting;            // client default reasoning mode
  cacheControl?: boolean;                  // default explicit prompt caching breakpoints (system + tools)
  memory?: boolean | MemoryConfig;         // default: disabled until enabled or ai.memory accessed
  knowledge?: boolean | KnowledgeConfig;   // default: lazy dual-pool KnowledgeService sharing SQLite DB
  externalCache?: boolean | ExternalCacheConfig; // unified public external cache (`client.knowledge.cache`, `ai_ext_cache_*`)
  keywordExpand?: KeywordExpandConfig;     // opt-in remote multilingual keyword semantic expansion (`POST /v1/expand`)
  tools?: ToolSpec[];                      // registered immediately on client.tools
  mcp?: McpRegistration[];                 // queued for lazy connect on first turn (or await client.tools.ready())
  mcpInitPolicy?: "throw" | "warn";        // default: "throw" ("warn" degrades gracefully; retry via retryFailedMcp())
  hooks?: AIClientHooks;                   // fail-open
  logger?: Logger;                         // silent by default
}
```

Methods:
- `session(options: SessionOptions): Session`
- `loadSession(userId, sessionId, options?: Pick<SessionOptions, "reasoning" | "system" | "knowledge" | "memory" | "pinSession" | "tools" | "inheritClientTools" | "maxToolRounds" | "optimisticLocking" | "persistToolsOnError" | "hooks" | "logger">): Promise<Session | null>` (pre-hydrates loaded `SessionData` to avoid a duplicate read)
- `listSessions(userId, options?: ListSessionsOptions): Promise<SessionData[]>`
- `deleteSession(userId, sessionId): Promise<boolean>` (also unpins session in `LoadBalancedProvider`)
- `get memory(): MemoryManager` (lazy init; shares `SQLiteStorage` DB when available)
- `get knowledge(): KnowledgeService` (lazy init; unwraps `CachedStorage`, shares `SQLiteStorage` DB via physically isolated `ai_kb_*` / `ai_tag_kb_*` tables)
- `get tools(): ToolRegistry` (client-wide registry for custom `ToolSpec`s and remote Streamable HTTP MCP servers; inherited by sessions unless `inheritClientTools: false`; closed automatically by `close()` / `closeAsync()`)
- `buildExternalContext(options: ExternalContextOptions): Promise<ExternalContextResult>` (generic helper combining knowledge + memory for any external loop)
- `flushMemory(): Promise<void>`
- `getHealth(): Promise<AIClientHealth>`
- `close(): void` (sync; stops knowledge watchers, cancels pending mirror timers, does NOT await memory queue)
- `closeAsync(): Promise<void>` (flushes pending memory writes, then calls `close()`)
- `getStorage(): IStorage`
- `getProvider(): IProvider`
- `getContextBuilder(): SessionContextBuilder`

Auto-enables `LoadBalancedProvider` when ANY of: `targets.length > 0`, `baseUrls.length > 1`, `apiKeys.length > 1`, `Boolean(cfg.loadBalance)`, `Boolean(options.sessionAffinity)`.

### 3.2 `Session` (`src/session/session.ts`)

```ts
interface SessionOptions {
  userId: string;                          // required, non-empty
  sessionId: string;                       // required, non-empty
  system?: string;
  knowledge?: SessionKnowledgeOptions;
  webCache?: boolean | SessionExternalCacheOptions; // conservative pre-put RAG + inline `<<<AI_WEB_CACHE>>>` extraction
  metadata?: Record<string, unknown>;
  pinnedTarget?: number | string | EndpointTarget;
  pinSession?: boolean;                    // per-session override for session pinning
  reasoning?: ReasoningSetting;
  memory?: boolean | string[] | SessionMemoryOptions;
  tools?: ToolSpec[];                      // ToolDefinition & { execute?: ToolHandler }
  inheritClientTools?: boolean;            // default: true (merges client.tools + session tools by name)
  maxToolRounds?: number;                  // default: 5
  parallelToolCalls?: boolean;             // default: true (results always appended in call order)
  toolTimeoutMs?: number;                  // optional per-tool execution timeout
  cacheControl?: boolean;                  // optional explicit prompt caching breakpoint (e.g. Anthropic)
  optimisticLocking?: boolean;             // default: true (uses compareAndSwapSession when supported)
  persistToolsOnError?: boolean;           // default: true (keeps executed tool history if later round fails)
  hooks?: AIClientHooks;
  logger?: Logger;
}

interface SessionChatOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  reasoning?: ReasoningSetting;
  cacheControl?: boolean;                  // per-turn override for prompt caching breakpoints
  tools?: ToolSpec[];                      // overrides session default tools
  toolChoice?: ToolChoice;                 // "auto" | "none" | "required" | { name: string }
  maxToolRounds?: number;                  // overrides session default (5)
  parallelToolCalls?: boolean;             // per-turn override (default: true)
  toolTimeoutMs?: number;                  // per-turn override
  autoExecuteTools?: boolean;              // default: false (opt-in multi-round tool loop in chatStream()/stream())
  persistToolsOnError?: boolean;           // per-turn override
  customOptions?: Record<string, unknown>;
}

interface SessionJsonOptions<T = unknown> extends SessionChatOptions {
  schema?: Record<string, unknown>;        // ephemeral guidance + native responseFormat when supported
  schemaName?: string;                     // default: "response"
  strict?: boolean;                        // default: false (OpenAI json_schema strict mode)
  structuredOutput?: "auto" | "none";      // default: "auto"
  validate?: (data: unknown) => T;         // Zod/Valibot compatible
  maxParseRetries?: number;                // default: 1
}
```

Return types:
- `chat(input: MessageInput, options?: SessionChatOptions): Promise<SessionChatResult>`
  - `SessionChatResult`: `{ message, content, reasoning?, toolCalls?, toolRounds?, stopReason?, usage?, compacted?, cached?, target?, raw? }`
  - Auto-executes tool loops when tools define `execute` (bounded by `maxToolRounds`).
- `chatJson<T>(input: MessageInput, options?: SessionJsonOptions<T>): Promise<SessionJsonResult<T>>`
  - Adds `data: T`. Passes native `responseFormat` (`json_schema` / `json_object`) to providers when `structuredOutput !== "none"` — OpenAI-compatible (regardless of custom protocol name) emits `response_format`, Gemini emits `responseMimeType: "application/json"` + sanitized `responseSchema`. Supports objects, arrays, and primitive JSON values via `parseTolerantJson()`, enforces `noCache: true`, skips inline memory prompt injection, and does not implicitly inherit `defaultTools`. Rolls back all messages/state added during the call if all attempts fail.
- `Usage`: `{ promptTokens?, completionTokens?, totalTokens?, cachedTokens?, cacheCreationTokens?, reasoningTokens? }` — preserved across OpenAI (chat/stream), Anthropic (chat/stream), and Gemini, and forwarded to `createOTelHooks()`.
- `ContextManager`: includes dynamic EMA token usage calibration (`recordActualUsage(estimated, actual, sessionKey?)`, `getCalibrationFactor(sessionKey?)`, clamped `[0.5, 2.5]`), automatically updated by `Session.chat()`, `Session.chatJson()`, and `Session.stream()`.
- `apiMode: "responses"` (`OpenAICompatibleProvider`): merges `request.tools` (`{ type: "function", ... }`) with any raw provider-native entries passed via `customOptions.tools` (e.g. `{ type: "web_search" }`, `{ type: "file_search" }`, `{ type: "code_interpreter" }`); explicit `customOptions.tools` function entries win on name clash. Server-side built-in call items (e.g. `web_search_call`) are ignored by response/stream parsers so local tool loops only execute `function_call` items.
- `CachedStorage`: accepts optional `logger?: Logger` in `StorageCacheOptions` (replaces direct `console.warn` on CAS fallback).
- `chatStream(input: MessageInput, options?: SessionChatOptions): Promise<AsyncIterable<ProviderChunkResponse>>`
  - Assembles streaming tool-call deltas into `chunk.toolCalls` on completion; does **NOT** auto-execute tools unless `autoExecuteTools: true` is passed (which runs bounded rounds and emits `chunk.toolEvent` for `call`/`result` while streaming text deltas).
  - Handles early `break`/`return` cleanly via `finally` and session `opLock`.
- `stream(input: MessageInput, options?: SessionChatOptions): Promise<SessionStream>`
  - Wraps `chatStream()` with `SessionStream`.

Other methods:
- Static: `Session.clearCachedVersion(storage, userId, sessionId): void`
- Memory: `remember(input)`, `recall(query, options?)`, `flushMemory()`, `getMemoryManager()`
- Knowledge: `getKnowledgeService()`
- State: `getHistory()`, `getSummary()`, `getMetadata()`, `updateMetadata(metadata)`, `clearHistory()`, `delete()`, `getData()`, `reload()`, `getMessageCount()`
- Pinning: `getPinnedTarget()`, `getPinnedTargetInfo()`, `pinTarget(target)`, `unpinTarget()`
- Branching/Export: `rollback()`, `fork(newSessionId?, upToMessageIndex?)`, `export(format: "markdown" | "json" = "markdown")`, `close()`

Note: `MessageInput` is `string | { role?: MessageRole; content: MessageContent; toolCalls?: ToolCall[]; toolCallId?: string; name?: string; metadata?: Record<string, unknown> }`. `ToolCall` includes optional `argumentsParseError?: string` (set when upstream JSON arguments fail to parse; `Session.chat()` refuses to execute tools with parse errors and returns an error tool result to the model). `IProvider` includes optional `getCacheIdentity?(): Record<string, unknown>` used by `CachedProvider` to avoid cross-model/cross-endpoint cache collisions.

### 3.3 `SessionStream` (`src/session/session-stream.ts`)

Single-consumption `AsyncIterable<ProviderChunkResponse>`:
- Chainable listeners: `.onText(cb)`, `.onReasoning(cb)`, `.onFinish(cb)`
- Promise helpers: `.text(): Promise<string>`, `.reasoning(): Promise<string>`, `.finalResult(): Promise<{ content, reasoning?, usage? }>`
- Web streaming: `.toReadableStream(format: "text" | "sse" = "text"): ReadableStream<Uint8Array>` (propagates cancel)
- Node HTTP streaming: `.pipeToResponse(res, { format?: "text" | "sse" }): Promise<void>`

---

## 4. Provider Configuration & URL Normalization

### 4.1 `ProviderConfig` / `LoadBalancedProviderOptions`

```ts
interface EndpointTarget {
  protocol?: "openai" | "anthropic" | "gemini" | (string & {});
  baseUrl: string;                         // REQUIRED
  apiKey?: string;
  model?: string;
  weight?: number;                         // default: 1
  headers?: Record<string, string>;
  customOptions?: Record<string, unknown>;
}

interface LoadBalanceOptions {
  strategy?: "round-robin" | "random" | "weighted" | "priority"; // default: "round-robin"
  cooldownMs?: number;                     // default: 30000
  maxRetries?: number;
  sessionAffinity?: boolean;
  repinOnFailover?: boolean;               // default: true
  failoverOnAuthError?: boolean;           // default: true (only when another target has a different apiKey)
  maxPinnedSessions?: number;              // default: 10000
}

type ReasoningSetting =
  | boolean
  | "none" | "low" | "medium" | "high"
  | { enabled?: boolean; effort?: "none" | "low" | "medium" | "high"; budgetTokens?: number };
```

### 4.2 URL Normalization Rules (ALL providers require non-empty `baseUrl`)

| Protocol | `baseUrl` Input | Final Endpoint |
| --- | --- | --- |
| `openai` | `.../v1` | `${base}/chat/completions` (unchanged if already ends with `/chat/completions`) |
| `anthropic` | `https://api.anthropic.com` | `${base}/v1/messages` (or `${base}/messages` if ends with `/v1`; unchanged if ends with `/messages`) |
| `gemini` | `https://generativelanguage.googleapis.com` | `${base}/v1beta/models/${model}:generateContent` (or `:streamGenerateContent?alt=sse`; keeps `/v1` or `/v1beta` if already present) |

### 4.3 SDK-Internal `customOptions` Keys (Stripped Before Upstream HTTP Call)

| Key | Type | Default | Effect |
| --- | --- | --- | --- |
| `noCache` | `boolean` | `false` | Bypass `ResponseCache` read/write (also forced `true` for `inline` memory turns) |
| `maxRetries` | `number` | `2` | Per-target HTTP retry count (disabled/bypassed inside `LoadBalancedProvider` child targets for fast failover) |
| `retryDelayMs` | `number` | `1500` | Base exponential backoff delay |
| `timeoutMs` | `number` | `60000` | Per-request timeout via `AbortSignal` |

### 4.4 `LoadBalancedProvider` Runtime Methods
- `getHealth(): LoadBalancerHealth`
- `pinSession(sessionId, target, userId?)` / `unpinSession(sessionId, userId?)` / `getPinnedTargetIndex(sessionId, userId?)` / `getPinnedTarget(sessionId, userId?)` / `clearPinnedSessions()` / `getPinnedSessionsCount()` / `getAllPinnedSessions()` (composite key isolates sessions across tenants when `userId` is provided)
- `updateTargets(targets)` / `addTarget(target)` / `setStrategy(strategy)` / `getTargets()`
- `markCooldown(index, durationMs?)` / `isCoolingDown(index)` / `findTargetIndex(target)` / `selectTargetIndex(...)`
- Helper utilities exported from `src/provider/utils.ts` (available on both `ai-session` and `ai-session/core`): `redactUrl`, `appendEndpointUrl`, `mergeHeaders`.

---

## 5. Unified Dual-Pool Knowledge Base (`client.knowledge` / `KnowledgeService`)

Sources: `src/types/knowledge.ts`, `src/knowledge/knowledge-service.ts`, `src/knowledge/fs-sync.ts`, `src/storage/sqlite-knowledge-store.ts`, `src/storage/knowledge-store-inmemory.ts`.

Physically isolated dual pools under one API:
- **`knowledge.kb` (Application Pool, `ai_kb_*`)**: named KBs (`kbId`, must not contain `:`). Methods: `register(input)`, `registerGroups(input)` (auto-mounts entity subdirectories and/or standalone `.md`/`.markdown`/`.txt` files as isolated KBs with `layout: "auto" | "subdirs" | "files"`, nested multi-level `depth` support e.g. `depth: 2` embedding `[group: ...]` metadata, per-KB `mode: "rag" | "skeleton" | "full"`, frontmatter/H1 metadata extraction for `title`/`description`/`aliases`, root `watch` for live add/edit/delete, and `pruneDeleted`), `route(options)` (deterministic + `[group: ...]` + history-aware + optional fast-LLM entity router preventing cross-entity BM25 overlap; `fallbackToAll: false` by default; optional `routerProvider` LLM fallback only runs when candidate `sources.length <= 40`, returning `[]` above 40), `upsert(input)`, `sync(kbId)`, `deleteDoc(kbId, docId)`, `delete(kbId)`, `getSource(kbId)`, `listSources(kbIds?)`, `listDocs(kbId)`, `search(options)`, `buildContext(options)`.
- **`knowledge.tag` (Multi-Tenant Scoped Tag Pool, `ai_tag_kb_*`)**: reuses `parseScopedTag()` (`user:<id>:<tag>`, `shared:<tag>`, `org:<id>:<tag>`, `project:<id>:<tag>`, `team:<id>:<tag>`). Default `allowSharedWrite: false`. Methods: `upsert(input)`, `syncDirectory(input)`, `deleteDoc(input)`, `deleteTag(input)`, `listSources(input)`, `listDocs(input)`, `search(options)`, `buildContext(options)`.
- **Unified helpers**: `search(options)`, `buildContext(options)`, `listAvailableSources(options)`, `createTool(options)` (generic `ToolSpec` with server-verified source whitelist intersection; never trusts caller-supplied `userId` or unauthorized sources; returns `{ matchedKbs, matchedTags, injectedTokens, context, sources }` with metadata-only `sources` to avoid duplicating chunk content; default description guides cross-lingual keyword queries and synonym retry; supports optional `transformQuery` and `autoRoute` so smaller models only pass `{ query }`), `getStats()`, `closeWatchers()`, `close()`.
- **Cross-lingual query expansion**:
  - `KnowledgeQueryTransformFn` (`transformQuery?: (query, { kbs, readTags, history? }) => Promise<string> | string`) is supported on `kb.search/buildContext`, `tag.search/buildContext`, `knowledge.search/buildContext`, `knowledge.createTool`, `SessionOptions.knowledge`, and `AIClient.buildExternalContext({ knowledge })`. It runs fail-open using **dual-path RRF retrieval** (preserving the original query alongside the transformed query, deferring `fallbackOnNoMatch` until both fail, and fetching non-RAG sources once).
  - `createQueryExpander(options)` (`src/knowledge/query-expander.ts`, pure core export): lightweight fail-open helper with trivial-greeting skip, deterministic `glossary`, bounded LRU cache, pure-ASCII fast-path skip, timeout-guarded LLM keyword+synonym expansion preserving IDs/proper nouns (`preserveOriginal: false` by default since callers run dual-path retrieval). Compatible with both `knowledge.transformQuery` and `memory.retrieval.transformQuery`.
  - `createCrossLingualPreset(options)` (`src/knowledge/query-expander.ts`, pure core export): one-line `{ knowledge, memory }` config preset for `new AIClient(...)` combining `createQueryExpander()` with cross-lingual memory settings (`memoryLanguage: "auto" | "match" | "en"`).
  - `createRemoteKeywordExpander(config)` (`src/knowledge/keyword-expand-client.ts`, pure core export): zero-dependency fail-open HTTP client for external `keyword-semantic-service` (`POST /v1/expand`, `POST /v1/terms/ingest`, `POST /v1/embed`, `POST /v1/kb/upsert|delete|search`) with bounded LRU + TTL caching, bearer auth, `embed()`, `vectorSearch`, and `composeKnowledgeTransformQuery` / `composeMemoryTransformQuery`. Setting `AIClientOptions.keywordExpand` (`{ baseUrl, apiKey?, namespace?, includeShared?, langs?, topK?, perLang?, minScore?, autoIngest?, timeoutMs?, cacheSize?, cacheTtlMs?, minLength?, applyToMemory?, vectorSearch?, vectorMinScore?, syncVectors?, fetch?, onError? }`) automatically wires fail-open multilingual query expansion across `client.knowledge` (and `client.memory` unless `applyToMemory: false`), plus hybrid semantic `vectorSearch` + fire-and-forget chunk sync on KB/tag writes and deletes (unless `vectorSearch: false` / `syncVectors: false`).
  - `extractMarkdownMetadata(content)` (`src/knowledge/markdown-chunker.ts`, pure core export): parses optional YAML-like frontmatter (`title`, `description`, `aliases`/`tags`) with `# H1` and opening-paragraph fallback.
  - Client-level `KnowledgeConfig.transformQuery` applies as default across all searches, and `SessionOptions.knowledge.autoRoute` (`boolean | Omit<KbRouteOptions, "query" | "kbs" | "history">`) narrows each turn strictly to matched entity KB(s).
- **Reply-language preservation & zero-waste packing**: Both `<retrieved_knowledge_context>` and `<retrieved_memory_context>` include a notice instructing the model to respond in the user's current language unless explicitly asked otherwise. `mode: "full"` applies **per KB** (not globally): it stores the document unchunked and bypasses FTS5/lexical search for that matched KB. `buildContext()` deduplicates identical chunk content across pools/docs/tags, skips automatic TOC when 0 chunks match (unless `includeTOC: true` is explicitly passed), and skips oversized chunks whole (without truncation — ensure `maxTokens` exceeds single-doc size when using `mode: "full"`) to pack smaller relevant chunks within budget. `MemoryRetriever` similarly deduplicates identical normalized summaries across scopes and packs smaller relevant memories within `maxMemoryTokens`.

Defaults (`DEFAULT_KNOWLEDGE_DEFAULTS`): `mode: "rag"`, `limit: 15`, `maxSectionTokens: 800`, `overlapTokens: 60`, `fallbackOnNoMatch: false`, `includeTOC: true`, `allowSharedWrite: false`, `maxTagsPerSession: 20`, `watchDebounceMs: 300`.

Note: `Session` turns using `knowledge.readTags` automatically set `noCache: true` to prevent cross-tenant `ResponseCache` collisions.
Forced `toolChoice` (`"required"` / `{ name: string }`) applies on round 0 only and automatically reverts to `"auto"` on subsequent tool rounds in `session.chat()` and `session.chatStream()`/`stream()` so the model can synthesize its final reply without looping. Additionally, when a single read-only `knowledge.createTool()` is attached and `toolChoice` is unset/`"auto"`, if a lightweight model prematurely refuses or claims lack of access without calling tools, `session.chat()` automatically retries round 0 once forcing that read-only knowledge tool (without persisting the discarded refusal).

Pure core exports in `ai-session/core`: `KnowledgeService`, `InMemoryKnowledgeStore`, `IKnowledgeStore`, `query-utils`, `createQueryExpander`, `createCrossLingualPreset`, `syncKnowledgeGroups`, `routeKnowledgeBases`, `chunkMarkdown`, `extractMarkdownMetadata`, `extractMarkdownTOC`, `extractCodeSkeleton`.

---

## 6. Persistent Cross-Session Memory

Sources: `src/types/memory.ts`, `src/memory/memory-manager.ts`, `src/memory/tag-utils.ts`.

### 6.1 Shorthand & Scoped Tags
- `memory: true` → private tag `user:<userId>:default`
- `memory: ["coding", "shared:sop"]` → read both; write only private unless `allowSharedWrite: true`
- Scoped prefixes: `user:<id>:<tag>`, `shared:<tag>`, `org:<id>:<tag>`, `project:<id>:<tag>`, `team:<id>:<tag>`, or bare `<tag>` (resolves to `user:<userId>:<tag>`).
- Cross-user `user:<otherId>:*` tags are rejected.

### 6.2 `DEFAULT_MEMORY_DEFAULTS`

| Constant | Default | Meaning |
| --- | --- | --- |
| `extractMode` | `"async"` | Dedicated out-of-band JSON extraction (auto-reuses `AIClient` provider); set `"inline"` to opt into single-call `<<<AI_MEMORY>>>...<<<END_AI_MEMORY>>>` |
| `injectionPosition` | `"ephemeral-context"` | Request-only container before last user message (KV-cache friendly) |
| `topK` / `maxTopK` | `5` / `10` | Injected memory count bounds |
| `maxMemoryTokens` | `1200` | Total memory context token cap |
| `maxCandidates` | `80` | Per-channel candidate pool |
| `minScore` | `0.25` | Minimum final score to inject |
| `rrfK` | `60` | Reciprocal Rank Fusion constant |
| `recencyFloor` | `0.3` | Ebbinghaus decay floor |
| `maxEntriesPerTag` | `1000` | Auto-prune threshold per `(scope, tag)` |
| `maxSummaryLength` | `800` | Extracted summary char cap |
| `maxKeywordsPerMemory` | `16` | Keyword index cap per memory (sized for bilingual source + English pivot keywords) |
| `minKeywordLength` / `maxKeywordLength` | `2` / `32` | Keyword length bounds |
| `minUserMessageLength` | `4` | Min turn length to trigger extraction |
| `minImportanceToStore` | `0.2` | Min importance (0–1) |
| `allowSharedWrite` | `false` | OWASP ASI06 shared-scope write gate |
| `maxTagsPerSession` | `20` | Tag count cap per session |
| `injectionPolicy` | `"reject"` | `"reject" \| "warn"` on prompt-injection detection |
| `dedupJaccardThreshold` | `0.8` | L1 deduplication/merge threshold |
| `idfCommonRatioThreshold` / `idfPenaltyMultiplier` | `0.4` / `0.35` | Common-term IDF downweighting |
| `enableConflictResolution` | `false` | L2 `supersedesHint` conflict evolution |

Half-life days (`DEFAULT_MEMORY_HALF_LIFE_DAYS`): `episode: 14`, `fact: 30`, `decision: 60`, `preference: 180`, `rule: 180`, `pinned: Infinity`.

### 6.3 `MemoryManager` Methods (`ai.memory` / `session.getMemoryManager()`)
`init()`, `add(input)`, `ingest(candidate, opts?)`, `search(options)`, `getById(id)`, `update(id, patch)`, `pin(id, pinned?)`, `delete(id, hardDelete?)`, `list(filter?)`, `listTags(scope?)`, `getStats(scope?, tag?)`, `getEvents(memoryId)`, `renameTag(scope, oldTag, newTag)`, `mergeTags(scope, sources, target)`, `clearTag(scope, tag, hardDelete?)`, `prune(scope?, tag?)`, `consolidate({ scope, tag, dryRun?, provider?, maxMemoriesToInspect? })`, `export(options?)`, `import(data, options?: { skipValidation?: boolean; allowSharedWrite?: boolean })`, `trackExtraction(promise)`, `flush()`, `cancelPendingTimers()`, `close()`.

Plugin slots on `MemoryRetrievalOptions`: `vectorSearch`, `embedder`, `reranker`, `transformQuery` (`MemoryQueryTransformFn`, fail-open, merges original + expanded keywords).
Extraction language policy (`MemoryConfig.extractLanguage` / `SessionMemoryOptions.extractLanguage`): `"auto"` | `"match"` (default: `summary` in user language + bilingual `keywords` with canonical English terms & verbatim IDs) | `"en"` (`summary` and canonical `keywords` in English). L1 dedup also recognizes cross-lingual duplicates of the same `kind` with strong shared normalized keyword overlap (`>= 3` shared keywords and Jaccard `>= max(0.85, dedupJaccardThreshold)`).
Custom persistence: implement `IMemoryStorage` (`src/storage/memory-storage-interface.ts`) and pass to `AIClientOptions.memory.storage`.

---

## 7. Storage, Cache & Context

### 7.1 `IStorage` Contract (`src/storage/storage.ts`)
- `saveSession(session: SessionData): Promise<void>`
- `loadSession(userId: string, sessionId: string): Promise<SessionData | null>`
- `updateSession(session: SessionData): Promise<void>`
- `deleteSession(userId: string, sessionId: string): Promise<boolean>`
- `listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]>`
  - `ListSessionsOptions`: `{ limit?, offset?, search?, sortBy?: "updatedAt" | "createdAt", sortOrder?: "asc" | "desc" }`
- `compareAndSwapSession?(session: SessionData, expectedVersion?: number): Promise<void>` (optional atomic CAS; throws `ConflictError` on mismatch or when `expectedVersion > 0` for a missing/deleted row; implemented on all built-in adapters)

`SessionData.version?: number` tracks the monotonic optimistic-locking counter. Same-process dual `Session` instances sharing an `IStorage` also serialize through a WeakMap keyed mutex and auto-refresh on version bumps.

### 7.2 Built-in Storage Adapters

| Class | Constructor Options | Notes |
| --- | --- | --- |
| `SQLiteStorage` | `{ dbPath?: string }` (default `"./data/ai-session.db"`, or `":memory:"`) | Node >= 22.5, WAL + `mmap_size=256MB`; `session_storage` v3: dedicated `version` column, cascading FK on `ai_session_messages` (single source of truth, no legacy fallback), prefix-fingerprint fast-path sync; helpers: `pruneInactiveSessions()`, `getStorageStats()`, `checkpoint()`, `optimize()`, `vacuum()` |
| `SQLiteKnowledgeStore` | `{ db?, dbPath?, ownsConnection?, tokenizer?: "unicode61" \| "trigram" }` | Dual-pool isolated tables with cascading FKs & **external-content FTS5 + triggers**: `ai_kb_*` (+ `ai_kb_fts`) and `ai_tag_kb_*` (+ `ai_tag_kb_fts`), `ai_schema_migrations` (`knowledge_storage` v2); helpers: `rebuildFTS()`, `optimize()`. Configurable via `AIClientOptions.knowledge.tokenizer` |
| `SQLiteExternalCacheStore` | `{ db?, dbPath?, ownsConnection?, tokenizer?: "unicode61" \| "trigram" }` | Physically isolated public external cache (`ai_ext_cache_entries` + external-content FTS5 `ai_ext_cache_fts` + triggers), `ai_schema_migrations` (`external_cache_storage` v1); fresh/stale/expired TTL windows, URL-overlap/topic/query merge, `prune()`, `rebuildFTS()`, `optimize()` |
| `InMemoryExternalCacheStore` | none | Runtime-agnostic in-memory `IExternalCacheStore` (`ai-session/core`) |
| `SQLiteMemoryStorage` | `{ db?, dbPath?, ownsConnection?, tokenizer?: "unicode61" \| "trigram" }` | Dual-index (`ai_memory_keywords` + `rowid`-aligned `ai_memories_fts`), `ai_schema_migrations` (`persistent_memory` v3); helpers: `pruneEvents({ olderThanMs?, maxEvents? })`, `optimize()`, `rebuildFTS()`. Configurable via `AIClientOptions.memory.tokenizer` |
| `InMemoryKnowledgeStore` | none | Runtime-agnostic dual-pool in-memory store (`ai-session/core`) |
| `MemoryStorage` | none | In-memory Map |
| `CachedStorage` | `(underlying: IStorage, { ttlMs?: 600000, maxSessions?: 500, logger?: Logger })` | L1 LRU with write-through ordering; `AIClient` unwraps it automatically for SQLite companion stores |
| `RedisStorage` | `(client: RedisLikeClient, { prefix?: "ai-session", ttlSeconds?: 0, flavor?: "auto" \| "ioredis" \| "node-redis", clusterSafeHashTag?: false })` | Uses per-user Set index (no `KEYS` scan), batched `MGET` (500/batch), Lua `EVAL` atomic CAS & update, and optional `{userId}` hash tags for Redis Cluster |
| `D1Storage` | `(db: D1LikeDatabase, { tableName?: "ai_sessions", messagesTableName? })` | Call `await d1Storage.init()` before use; dedicated `version` column, normalized `*_messages` table (single source of truth, FK cascade), `batch()` atomicity, `appendMessages()`, `getMessageRowCount()`, `pruneInactiveSessions()` |
| `D1MemoryStorage` | `(db: D1LikeDatabase)` | Pure runtime-agnostic (`ai-session/core`) Cloudflare D1 `IMemoryStorage` mirroring `SQLiteMemoryStorage` v3 (`ai_memories*`, optional `ai_memories_fts` + `LIKE` fallback, `pruneEvents()`, `rebuildFTS()`) |
| `D1KnowledgeStore` | `(db: D1LikeDatabase)` | Pure runtime-agnostic (`ai-session/core`) dual-pool D1 `IAsyncKnowledgeStore` (`ai_kb_*` + `ai_tag_kb_*`, cascading FKs, external-content FTS5 triggers + `LIKE` fallback). **Cannot** be passed directly to `AIClientOptions.knowledge.store` / `KnowledgeService` (which require synchronous `IKnowledgeStore`) |
| `PostgresStorage` | `(pool: PgLikePool, { tableName?: "ai_sessions", messagesTableName? })` | Call `await pgStorage.init()` before use; dedicated `version BIGINT` column, normalized `JSONB` `*_messages` table (single source of truth, FK cascade), optional `pool.connect()` transactions, `appendMessages()`, `getMessageRowCount()`, `pruneInactiveSessions()`, `ANY($2)` batch load |
| `PostgresMemoryStorage` | `(pool: PgLikePool)` | Pure runtime-agnostic (`ai-session/core`) PostgreSQL `IMemoryStorage` (`JSONB`, generated `tsvector` + `GIN`, `pruneEvents()`) |
| `PostgresKnowledgeStore` | `(pool: PgLikePool)` | Pure runtime-agnostic (`ai-session/core`) dual-pool PostgreSQL `IAsyncKnowledgeStore` (`ai_kb_*` + `ai_tag_kb_*`, generated `tsvector` + `GIN`, `ILIKE` fallback). **Cannot** be passed directly to `AIClientOptions.knowledge.store` / `KnowledgeService` (which require synchronous `IKnowledgeStore`) |

### 7.3 `ContextManagerOptions` (`src/context/context-manager.ts`)
- `maxContextTokens`: `4096`
- `compactThresholdRatio`: `0.75`
- `compactThresholdTokens`: optional explicit override
- `keepRecentMessages`: `4` (min `2`)
- `autoCompact`: `true`
- `tokenEstimator`: `defaultTokenEstimator`
- `compactPrompt`: optional custom summary template
- `keepRecentImageMessages`: optional cap preserving full image payloads only on the most recent N image-bearing messages in projected requests (older images replaced with `omittedImagePlaceholder`, default `"[image omitted from earlier turn]"`, without mutating persisted history).
- Standalone helpers (both `ai-session` and `ai-session/core`): `pruneHistoricalImages`, `fromMcpClient` (zero-dependency duck-typed MCP client adapter; forwards optional `{ signal }` as 2nd arg to `callTool` when present), `createHttpMcpClient` (zero-dep universal MCP Streamable HTTP client with `initialize`, `Mcp-Session-Id` tracking + 404 re-init, `closeEpoch` race guard, SSE + JSON responses with full-body timeout/signal enforcement & UTF-8 flush, `nextCursor` pagination, `apiKey`/`apiKeyHeader`/`headers`, `DELETE` close), `ToolRegistry` (`add`, `addMany(tools, sourceId?, { close? })`, `addMcp` with atomic swap & orphaned-source auto-close, `queueMcp`, `ready`, `retryFailedMcp`, `mcpInitPolicy: "throw" | "warn"`, `has`, `get`, `remove`, `removeSource`, `list`, `getSourceIds`, `getStats`, `getTools`, `clear`, `close`), `mergeToolSpecs`, `parseDataUrl`, `bytesToBase64`, `createImagePart`, `createDocumentPart`, `createAudioPart`. Node-only (`ai-session`): `createStdioMcpClient` (zero-dep line-delimited JSON-RPC 2.0 subprocess MCP client). Optional Node-only subpath (`ai-session/tools/webagent`): `createWebAgentTools`, `attachWebAgentTools`.
- `ExternalCacheService.saveToolResult()` skips caching when serialized JSON has `ok: false`, `error: "<string>"`, or `error: { ... }` (preventing accidental caching of `webagent-kit` / envelope error payloads).
- `SessionContextBuilder.buildContext(session, provider, options?: { signal?: AbortSignal; reservedSystemTokens?: number })` deducts reserved system tokens (KB + inline instruction + retrieved memory) and forwards `AbortSignal` to `summarizeConversation()` (with input truncation & default `maxTokens: 1024`).
- Incremental cursor fields on `SessionData`: `compactedMessageCount`, `lastCompactedMessageId`. Never splits `assistant(toolCalls)` / `role: "tool"` pairs during **both** compaction cursor selection and backwards token-budget truncation (drops oversized leading tool groups rather than exceeding `availableTokenBudget`, and strips leading corrupted orphan `role: "tool"` messages).

### 7.4 `ResponseCache` / `CachedProvider`
- Pure-JS SHA-256 request hashing (safe on Edge without `node:crypto`).
- Cache hit sets top-level `cached: true` on `ProviderChatResponse` / `ProviderChunkResponse`.
- Methods: `generateKey`, `get`, `set`, `has`, `delete`, `clear`, `getStats()` (`{ hits, misses, evictions, size, maxEntries, hitRate }`).

---

## 8. Observability & Errors

- Entrypoints: `ai-session` and `ai-session/core` both export `createOTelHooks` + duck-typed `OTelTracerLike`, `OTelSpanLike`, `OTelMeterLike`, `OTelCounterLike`, `OTelHistogramLike`, `CreateOTelHooksOptions` (zero runtime dependency on `@opentelemetry/api`).

`AIClientHooks` (All fail-open; `RequestStartEvent` / `RequestEndEvent` / `RequestErrorEvent` carry optional `requestId` for exact OTel span correlation):
`onRequestStart`, `onRequestEnd`, `onRequestError`, `onRequestCancel`, `onRetry`, `onFailover`, `onCacheHit`, `onCompact`, `onToolCall`, `onKnowledgeSearch`.

`Logger`: `{ debug?, info?, warn?, error? }` (compatible with `console`, `pino`, `winston`).

`AIClientHealth`: `{ ok, provider: { protocol, loadBalancer? }, cache?, storage: { type, cachedSessions?, schemaVersion? }, knowledge?: { enabled, kb?, tag?, cache? }, memory?: { enabled, totalMemories?, activeMemories?, tagCount? }, tools?: { count, sources, pendingMcp, failedMcp }, timestamp }`.

### 8.2 Error Hierarchy (`src/types/errors.ts`)
```text
Error
 └── AISessionError
      ├── StorageError
      │    └── ConflictError       (.userId, .sessionId, .expectedVersion?, .actualVersion?)
      ├── SessionNotFoundError   (.userId, .sessionId)
      ├── InvalidRequestError
      ├── CompactError
      └── ProviderError          (.statusCode?, .protocol?, .rawError?)
           ├── AuthenticationError
           └── RateLimitError
```

---

## 9. SQLite Tables Reference

- Session (`SQLiteStorage`, `session_storage` v3): `ai_sessions` (lightweight envelope with dedicated `version` column), `ai_session_messages` (append-only normalized message rows with cascading FK; single source of truth), `ai_schema_migrations`.
  - Extra `SQLiteStorage` helpers: `appendMessages(userId, sessionId, messages)`, `getMessageRowCount(userId, sessionId)`, `pruneInactiveSessions()`, `getStorageStats()`, `checkpoint()`, `optimize()`, `vacuum()`.
- Dual-pool knowledge (`SQLiteKnowledgeStore`, `knowledge_storage` v2):
  - App KB pool: `ai_kb_sources`, `ai_kb_docs`, `ai_kb_chunks`, `ai_kb_fts` (external-content FTS5 + triggers).
  - Scoped Tag KB pool: `ai_tag_kb_sources`, `ai_tag_kb_docs`, `ai_tag_kb_doc_tags`, `ai_tag_kb_chunks`, `ai_tag_kb_chunk_tags`, `ai_tag_kb_fts` (external-content FTS5 + triggers).
- Persistent memory (`SQLiteMemoryStorage`, `persistent_memory` v3): `ai_memories`, `ai_memory_tags`, `ai_memory_keywords`, `ai_memory_events`, `ai_memories_fts` (`rowid`-aligned FTS5), `ai_schema_migrations`.
- Public external knowledge cache (`SQLiteExternalCacheStore`, `external_cache_storage` v1): `ai_ext_cache_entries` (unified pool for opt-in Tool/MCP `knowledgeCache` results and verified inline `web_search` entries; soft/hard TTL windows, `cache_key` exact replay index, URL/topic/query merge), `ai_ext_cache_fts` (external-content FTS5 + triggers), `ai_schema_migrations`.
  - Default TTL tiers (`DEFAULT_EXTERNAL_CACHE_TTL_MS`): `realtime` (never cached), `short` (soft 1d / hard 7d; default for `knowledgeCache: true`), `medium` (soft 14d / hard 90d), `evergreen` (soft 180d / hard 365d).
  - Tool/MCP opt-in: `ToolSpec.knowledgeCache?: boolean | ToolKnowledgeCacheOptions`; `McpAdapterOptions.knowledgeCache?: boolean | ToolKnowledgeCacheOptions | McpKnowledgeCacheOptions` (`{ default?, perTool? }`).
  - Session opt-in: `SessionOptions.webCache?: boolean | SessionExternalCacheOptions` (default conservative `prePut: true` ephemeral `<retrieved_external_cache>`, `includeStale: true`, `inlineExtract: true` using `<<<AI_WEB_CACHE>>>...<<<END_AI_WEB_CACHE>>>` zero-leak filter with real-search + URL-whitelist verification).
  - Standalone tool: `client.knowledge.cache.createTool()` (default `"query_external_cache"`, intentionally separate from `query_knowledge`).

---

## 10. Maintenance Protocol

Whenever public APIs, types, defaults, storage adapters, providers, or behaviors change in `src/`:
1. Update `docs/AI/SKILL.md` (examples, recipes, pitfalls, decision table).
2. Update `docs/AI/AI_REFERENCE.md` (this file: signatures, defaults, tables, removed aliases).
3. Update affected guides (`README.md`, `README.zh-CN.md`, `docs/cloudflare-workers.md`, `docs/AI/ARCHITECTURE.md`, `CHANGELOG.md`).
4. Verify with `pnpm run typecheck && pnpm run build && pnpm test`.
