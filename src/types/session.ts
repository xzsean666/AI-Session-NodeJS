import type { Message, ToolCall } from "./message.js";
import type { SessionKnowledgeOptions } from "./knowledge.js";
import type {
  SessionExternalCacheOptions,
  ToolKnowledgeCacheOptions,
} from "./external-cache.js";
import type {
  EndpointTarget,
  ReasoningSetting,
  SourceCitation,
  StreamSearchEvent,
  TargetInfo,
  ToolChoice,
  ToolDefinition,
} from "./provider.js";
import type { SessionMemoryOptions, SessionMemorySnapshot, SessionMemorySource } from "./memory.js";
import type { AIClientHooks, Logger } from "./telemetry.js";

export interface ToolExecutionContext {
  callId: string;
  toolName: string;
  userId: string;
  sessionId: string;
  signal?: AbortSignal;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolExecutionContext
) => Promise<unknown> | unknown;

/**
 * Tool definition with an optional local `execute` handler for automatic agentic tool loops.
 */
export interface ToolSpec extends ToolDefinition {
  execute?: ToolHandler;
  /**
   * Opt-in public caching policy for deterministic, non-mutating, non-private tools.
   * Fresh hits return directly in 0ms without re-invoking `execute`; results are also
   * optionally indexed in FTS5 (`ai_ext_cache_fts`) for cross-query pre-put RAG.
   */
  knowledgeCache?: boolean | ToolKnowledgeCacheOptions;
}

export interface PinnedTargetInfo {
  index?: number;
  baseUrl?: string;
  protocol?: string;
  model?: string;
}

export interface SessionData {
  userId: string;
  sessionId: string;
  systemContext?: string;
  messages: Message[];
  summary?: string;
  /**
   * Number of leading messages already incorporated into `summary`.
   * Used by `ContextManager` to perform incremental compaction without re-summarizing older turns.
   */
  compactedMessageCount?: number;
  /**
   * ID of the last message incorporated into `summary`, allowing resilient cursor lookup.
   */
  lastCompactedMessageId?: string;
  metadata?: Record<string, unknown>;
  pinnedTarget?: PinnedTargetInfo;
  /**
   * Persisted non-sensitive memory configuration snapshot for restoring session tags on reload.
   */
  memoryConfig?: SessionMemorySnapshot;
  /**
   * Monotonic version counter used for optimistic concurrency control (`compareAndSwapSession`).
   */
  version?: number;
  createdAt: number;
  updatedAt: number;
}

export interface SessionOptions {
  userId: string;
  sessionId: string;
  /**
   * Static system prompt / persona string.
   * For RAG knowledge bases, configure `options.knowledge` instead.
   */
  system?: string;
  /**
   * Knowledge retrieval options for this session across `kb` and/or scoped `tag` pools.
   */
  knowledge?: SessionKnowledgeOptions;
  metadata?: Record<string, unknown>;
  /**
   * Explicit target index, baseUrl string, or EndpointTarget to pin this session to.
   */
  pinnedTarget?: number | string | EndpointTarget;
  /**
   * Enable or disable session pinning for this session.
   * If omitted, follows the provider/client loadBalance configuration.
   */
  pinSession?: boolean;
  /**
   * Default reasoning/thinking mode for all turns in this session.
   * Overrides the client/provider default and can itself be overridden per call.
   */
  reasoning?: ReasoningSetting;
  /**
   * Enable and configure persistent cross-session memory for this session.
   * - `true`: enable with default private tag (`user:<userId>:default`)
   * - `string[]`: enable with shorthand tags (supports `shared:`, `project:`, `org:`, `team:`, or bare private tags)
   * - `SessionMemoryOptions`: full per-session memory options (`readTags`, `writeTags`, `allowSharedWrite`, etc.)
   */
  memory?: boolean | string[] | SessionMemoryOptions;
  /**
   * Independent read-only memory sources retrieved with separate token/topK budgets and
   * rendered in isolated `<retrieved_context_source>` blocks (never added to `writeTags`).
   */
  memorySources?: SessionMemorySource[];
  /**
   * Enable and configure the unified public external knowledge cache for this session
   * (`ai_ext_cache_*`: conservative pre-put RAG + inline `<<<AI_WEB_CACHE>>>` extraction).
   */
  webCache?: boolean | SessionExternalCacheOptions;
  /**
   * Default tools available for every turn in this session.
   * When tools include an `execute` handler, `session.chat()` runs a bounded tool-calling loop automatically.
   */
  tools?: ToolSpec[];
  /**
   * Inherit tools registered on the parent `AIClient.tools` registry (default: `true`).
   * Session-level `tools` are merged on top (overriding client tools with the same name).
   * Set to `false` to isolate this session from client-wide tools/MCP servers.
   */
  inheritClientTools?: boolean;
  /**
   * Maximum number of automatic tool execution rounds per `chat()` call (default: 5).
   */
  maxToolRounds?: number;
  /**
   * Execute multiple tool calls requested within the same assistant turn in parallel (default: `true`).
   * Results are always appended in the original tool-call order.
   */
  parallelToolCalls?: boolean;
  /**
   * Optional default timeout in milliseconds applied to each local tool execution.
   */
  toolTimeoutMs?: number;
  /**
   * Enable explicit provider prompt caching breakpoints for turns in this session (e.g. Anthropic `cache_control`).
   */
  cacheControl?: boolean;
  /**
   * Enable optimistic concurrency control when the storage adapter implements `compareAndSwapSession`.
   * Defaults to `true`. Throws `ConflictError` if another process/worker modified this session concurrently.
   */
  optimisticLocking?: boolean;
  /**
   * When a multi-round tool-calling `chat()` turn fails after at least one tool has already executed,
   * persist the executed tool call/result messages instead of rolling them back so side-effect history
   * is not lost. Defaults to `true`.
   */
  persistToolsOnError?: boolean;
  /**
   * Optional per-session lifecycle hooks (composed with client-level hooks).
   */
  hooks?: AIClientHooks;
  /**
   * Optional per-session logger.
   */
  logger?: Logger;
}

export interface SessionChatOptions {
  /**
   * Optional per-turn system prompt override used only for the outbound provider request
   * (and compaction/token budgeting for that turn) without overwriting persisted `sessionData.systemContext`.
   */
  system?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * Override reasoning/thinking mode for this single turn (`false` to disable, `true` to enable, or effort/options).
   */
  reasoning?: ReasoningSetting;
  /**
   * Optional tools available for this turn (overrides session default tools).
   */
  tools?: ToolSpec[];
  /**
   * Controls how the model chooses among provided tools.
   */
  toolChoice?: ToolChoice;
  /**
   * Maximum automatic tool execution rounds for this turn (default: session setting or 5).
   */
  maxToolRounds?: number;
  /**
   * Override whether multiple tool calls in a single turn execute in parallel.
   */
  parallelToolCalls?: boolean;
  /**
   * Override per-tool execution timeout in milliseconds for this turn.
   */
  toolTimeoutMs?: number;
  /**
   * Override explicit provider prompt caching breakpoints for this turn.
   */
  cacheControl?: boolean;
  /**
   * When `true`, `chatStream()` / `stream()` automatically execute tool calls with
   * `execute` handlers across bounded rounds, streaming text deltas and `chunk.toolEvent`
   * notifications in real time. Defaults to `false` for backward compatibility.
   */
  autoExecuteTools?: boolean;
  /**
   * Optional override for whether executed tool messages are kept if a subsequent LLM round fails.
   */
  persistToolsOnError?: boolean;
  /**
   * Optional extra read-only memory sources attached for this turn only (merged with session sources by `id`).
   */
  extraMemorySources?: SessionMemorySource[];
  /**
   * Optional extra knowledge options merged for this turn only (`kbs` and `readTags` are unioned).
   */
  extraKnowledge?: SessionKnowledgeOptions;
  customOptions?: Record<string, unknown>;
}

export interface SessionChatResult {
  message: Message;
  content: string;
  /** Optional reasoning/thinking text when reasoning mode is enabled and returned by the provider. */
  reasoning?: string;
  /** Tool calls requested in the final assistant turn (when not auto-executed). */
  toolCalls?: ToolCall[];
  /** Number of automatic tool execution rounds completed during this turn. */
  toolRounds?: number;
  /** Stop reason reported by the provider. */
  stopReason?: string;
  /** Built-in search lifecycle events recorded during this turn (e.g. Responses API `web_search`). */
  searchEvents?: StreamSearchEvent[];
  /** Deduplicated source citations returned by provider built-in tools (e.g. `url_citation`). */
  citations?: SourceCitation[];
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
  };
  compacted?: boolean;
  cached?: boolean;
  target?: TargetInfo;
  raw?: unknown;
}

export interface SessionJsonOptions<T = unknown> extends SessionChatOptions {
  /**
   * Optional JSON Schema description injected as guidance and forwarded via native structured output
   * (`response_format` on OpenAI-compatible providers, `responseSchema` on Gemini).
   */
  schema?: Record<string, unknown>;
  /**
   * Optional schema name used by providers supporting named JSON schemas (default: `"response"`).
   */
  schemaName?: string;
  /**
   * Request strict schema enforcement on providers that support it (default: `false`).
   */
  strict?: boolean;
  /**
   * Native structured output mode (`"auto"` translates `schema`/JSON mode for supported providers;
   * `"none"` relies purely on prompt instructions). Defaults to `"auto"`.
   */
  structuredOutput?: "auto" | "none";
  /**
   * Optional runtime validator/parser (e.g. `(d) => zodSchema.parse(d)`).
   */
  validate?: (data: unknown) => T;
  /**
   * Number of corrective retry attempts if the model emits invalid JSON or fails validation (default: 1).
   */
  maxParseRetries?: number;
}

export interface SessionJsonResult<T> extends SessionChatResult {
  data: T;
}
