# Changelog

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
