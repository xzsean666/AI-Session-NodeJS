# Changelog

## Unreleased

### Added
- **Universal `ToolRegistry` & Client-Wide Tools (`client.tools`)**: Added `AIClientOptions.tools`, `AIClientOptions.mcp`, `AIClientOptions.mcpInitPolicy` (`"throw" | "warn"`), `SessionOptions.inheritClientTools` (default `true`), `AIClientHealth.tools` (`{ count, sources, pendingMcp, failedMcp }`), and `mergeToolSpecs()`. Supports atomic source replacement, automatic cleanup of overwritten orphaned MCP sources, cross-source name-collision warnings, and `retryFailedMcp()`.
- **Zero-Dependency Universal HTTP MCP Client (`createHttpMcpClient`)**: Vendor-neutral MCP Streamable HTTP client (exported from both `ai-session` and `ai-session/core`) with `initialize`, `Mcp-Session-Id` tracking + 404 re-init, `closeEpoch` race guard, JSON + SSE streaming responses with full-body timeout/abort enforcement and UTF-8 flush, `nextCursor` pagination, `apiKey`/`apiKeyHeader`/`headers`, redacted errors, and `DELETE` teardown.
- **Node-Only Stdio MCP Client (`createStdioMcpClient`)**: Zero-dependency line-delimited JSON-RPC 2.0 subprocess client exported exclusively from `ai-session` (keeping `ai-session/core` free of `node:child_process`).
- Updated `McpLikeClient.callTool` with optional `{ signal?: AbortSignal }` second parameter forwarded by `fromMcpClient()` only when present.

## 1.0.0 (2026-12-22)

### Breaking Changes (Legacy Baggage Removed)
- Removed implicit `fs.existsSync()` string-path guessing from `Session` constructor; pass explicit `system: { path: "./docs" }` (`KnowledgeConfig`) for knowledge bases. `src/session/session.ts` no longer imports `node:fs`.
- Removed duplicate config aliases:
  - `LoadBalanceOptions.pinSession` (use `sessionAffinity`)
  - `ProviderConfig.endpoints` (use `targets`)
  - `SessionOptions.systemContext` (use `system`; `SessionData.systemContext` remains the persisted field)
- Removed legacy `PRAGMA user_version` mirroring in SQLite stores; `ai_schema_migrations` is now the single source of truth for `session_storage` and `persistent_memory` schema versions.
- Removed `ContextManager` legacy summary-without-cursor fallback.
- `OpenAICompatibleProvider.chat()` no longer copies `reasoning_content` into `content` when `content` is empty.
- Unified `CachedStorage.loadSession()` / `deleteSession()` empty-key behavior to return `null` / `false` (matching `MemoryStorage` and `SQLiteStorage`).

### Production Hardening (Concurrency, Tool Safety & Context Integrity)
- Added `ConflictError` (extending `StorageError`), `SessionData.version`, and optional `IStorage.compareAndSwapSession(session, expectedVersion?)` with atomic implementations across `MemoryStorage`, `SQLiteStorage` (`json_extract`), `D1Storage` (`json_extract`), `PostgresStorage` (`jsonb`), `RedisStorage` (Lua `EVAL` with fallback), and `CachedStorage` (L1 invalidation on conflict).
- Replaced per-instance `Session.opLock` with a `WeakMap<IStorage, Map<string, Promise<void>>>` keyed mutex and committed-version tracker so multiple `Session` handles targeting the same `(userId, sessionId)` in one process serialize and refresh without lost updates.
- Added `SessionOptions.optimisticLocking` (default `true`) and `SessionOptions.persistToolsOnError` (default `true`, preventing silent erasure of executed tool call/result messages when a later LLM round fails).
- Fixed `ContextManager.buildContext()` backwards token-budget truncation so it never leaves leading orphaned `role: "tool"` messages (pulls owning `assistant(toolCalls)` back, or drops corrupted leading orphans).
- Batched `RedisStorage.listSessions()` `mGet`/`mget` calls in chunks of 500 to avoid Redis arg limits and V8 call-stack spread overflows on large user session sets.
- Updated `summarizeConversation()` / `ContextManager` to forward `sessionId`, `userId`, and default `reasoning: false` (plus optional `signal` via `SummarizeConversationOptions`).
- Added `Session.clearCachedVersion()` and invoked it from `AIClient.deleteSession()`.
- Added lightweight `test/docs-consistency.test.ts` guarding version sync, relative markdown links, and removed legacy aliases.
- Modularized `src/session/session.ts` by extracting `session-locks.ts`, `session-memory.ts`, and `session-turn.ts` with zero public API changes.
- Added normalized append-only `ai_session_messages` table to `SQLiteStorage` (schema v2) with O(delta) tail appends, `appendMessages()` / `getMessageRowCount()` helpers, message-row search in `listSessions()`, and transparent fallback/migration for legacy embedded JSON rows.
- Added zero-dependency OpenTelemetry bridge (`createOTelHooks` + `OTel*Like` interfaces in `src/telemetry/otel.ts`, exported from both `ai-session` and `ai-session/core`).
- Added ESLint 10 (`eslint.config.mjs`) and Prettier 3 (`.prettierrc.json`) dev tooling with `lint`, `format`, and `format:check` scripts.

### Major Features
- **Cross-Provider Tool / Function Calling**: Unified `tools`, `toolChoice`, `toolCalls`, `role: "tool"`, and `stopReason` across OpenAI, Anthropic, and Gemini, plus bounded multi-round auto-execution loops (`maxToolRounds`) in `Session.chat()`.
- **Structured JSON Output (`session.chatJson<T>()`)**: Tolerant JSON extraction, optional runtime `validate` callback (Zod/Valibot compatible), schema guidance, OpenAI `json_object` mode, and bounded corrective retries.
- **Observability & Health Checks**: Fail-open `AIClientHooks`, optional `Logger`, `ResponseCache.getStats()`, `LoadBalancedProvider.getHealth()`, and `AIClient.getHealth()`.
- **Pure Runtime-Agnostic Entrypoint (`ai-session/core`)**: Zero `node:fs` / `node:sqlite` / `node:module` / `node:path` imports for Edge/Worker runtimes.
- **MIT `LICENSE` & GitHub Actions CI**: Added matrix CI across Node 22/24.

### Reliability & Performance Fixes
- Incremental `ContextManager` compaction using `compactedMessageCount` and `lastCompactedMessageId` (eliminates repeated re-compaction and duplicate summarization).
- `Session.chatStream()` early-cancellation `finally` cleanup (prevents memory/DB drift on `break`/`return`).
- `CachedStorage` write-through ordering (persists to durable store before updating L1 cache).
- Default request timeout (`60s`), `response.body?.cancel()` before retry, and shared `extractProviderRequestOptions()` / `executeProviderFetch()` helpers.
- `LoadBalancedProvider`: passes default `reasoning` in `rebuildProviders()`, remaps pinned sessions by endpoint identity on `updateTargets()`, fails over on 401/403 when alternate API keys exist, and avoids mutating `res.raw` / `chunk.raw`.
- Anthropic: joins multiple `text`/`thinking` blocks, omits non-1 `temperature` with extended thinking, supports HTTP(S) `image_url`, includes cache tokens in streaming `usage`, and emits `done: true` on EOF.
- Gemini: emits `done: true` on EOF with last `usage`.
- `MemoryStreamFilter`: replaced `chunk.split("")` + `queue.splice()` with index cursor + small replay string.
- `AIClient.close()` cancels pending `MemoryManager` mirror export timers synchronously.
- Aligned Node engine requirement to `>=20.0.0` (`tsup` target `node20`; `node:sqlite` requires Node `>=22.5.0`).
