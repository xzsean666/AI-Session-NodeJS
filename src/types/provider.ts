import type { MessageRole, MessageContent, ToolCall } from "./message.js";
import type { AIClientHooks, Logger } from "./telemetry.js";

/**
 * JSON Schema-based tool/function definition accepted across OpenAI, Anthropic, and Gemini.
 */
export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export type ToolChoice = "auto" | "none" | "required" | { name: string };

export type KnownProviderProtocol = "openai" | "anthropic" | "gemini";
export type ProviderProtocol = KnownProviderProtocol | (string & {});

export interface EndpointTarget {
  protocol?: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  model?: string;
  weight?: number;
  headers?: Record<string, string>;
  customOptions?: Record<string, unknown>;
}

export type LoadBalanceStrategy = "round-robin" | "random" | "weighted" | "priority";

/**
 * Unified reasoning / thinking effort level across providers.
 * - `"none"`: disable reasoning/thinking
 * - `"low" | "medium" | "high"`: enable reasoning with the requested depth
 */
export type ReasoningEffort = "none" | "low" | "medium" | "high";

export interface ReasoningOptions {
  /** Enable (`true`) or disable (`false`) reasoning/thinking mode. */
  enabled?: boolean;
  /** Optional reasoning effort level (OpenAI / NVIDIA NIM / compatible). */
  effort?: ReasoningEffort;
  /** Optional explicit thinking token budget (Anthropic / Gemini). */
  budgetTokens?: number;
}

/**
 * Flexible reasoning mode configuration accepted at client, provider, session, or per-call level.
 */
export type ReasoningSetting = boolean | ReasoningEffort | ReasoningOptions;

export interface TargetInfo {
  index: number;
  baseUrl: string;
  protocol?: string;
  model?: string;
}

export interface LoadBalanceOptions {
  strategy?: LoadBalanceStrategy;
  cooldownMs?: number;
  maxRetries?: number;
  /**
   * Enable session affinity (Sticky Session / Session Pinning).
   * Requests with the same sessionId consistently pin to the same endpoint target,
   * maximizing prompt/prefix cache hit rates on LLMs (DeepSeek, Claude, OpenAI, vLLM).
   */
  sessionAffinity?: boolean;
  /**
   * Automatically re-pin to a new healthy target when the current pinned target encounters 429 or 5xx failures.
   * Defaults to true.
   */
  repinOnFailover?: boolean;
  /**
   * Automatically failover to another target on 401/403 authentication errors when targets use distinct API keys.
   * Defaults to true (only triggers when another target has a different API key).
   */
  failoverOnAuthError?: boolean;
  /**
   * Maximum number of pinned session mappings to retain in memory to prevent leaks.
   * Defaults to 10,000.
   */
  maxPinnedSessions?: number;
}

export interface ResponseFormat {
  type: "json_object" | "json_schema";
  /** Schema identifier used by providers supporting named JSON schemas (e.g. OpenAI). */
  name?: string;
  /** JSON Schema describing the expected response structure. */
  schema?: Record<string, unknown>;
  /** Enforce strict schema adherence when supported by the provider (defaults to false). */
  strict?: boolean;
}

export interface ProviderConfig {
  protocol: ProviderProtocol;
  baseUrl?: string;
  baseUrls?: string[];
  apiKey?: string;
  apiKeys?: string[];
  targets?: EndpointTarget[];
  model: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  loadBalance?: LoadBalanceOptions;
  /**
   * Default reasoning/thinking mode for requests sent through this provider.
   * Can be overridden per client, session, or chat/stream call.
   */
  reasoning?: ReasoningSetting;
  /**
   * OpenAI-compatible wire API mode:
   * - `"chat-completions"` (default): `/chat/completions`
   * - `"responses"`: OpenAI Responses API (`/responses`)
   */
  apiMode?: "chat-completions" | "responses";
  /**
   * Enable explicit provider prompt caching breakpoints by default (e.g. Anthropic `cache_control: { type: "ephemeral" }`).
   */
  cacheControl?: boolean;
  /**
   * Optional structured logger for retries, failovers, and diagnostics.
   */
  logger?: Logger;
  /**
   * Optional fail-open lifecycle hooks.
   */
  hooks?: AIClientHooks;
  customOptions?: Record<string, unknown>;
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Tokens served from provider prompt/prefix cache. */
  cachedTokens?: number;
  /** Tokens written into provider prompt cache (e.g. Anthropic `cache_creation_input_tokens`). */
  cacheCreationTokens?: number;
  /** Tokens consumed by reasoning/thinking (e.g. OpenAI `reasoning_tokens`, Gemini `thoughtsTokenCount`). */
  reasoningTokens?: number;
}

export interface ChatMessage {
  role: MessageRole;
  content: MessageContent;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ProviderChatRequest {
  model?: string;
  messages: ChatMessage[];
  system?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * Optional tool/function definitions exposed to the model.
   */
  tools?: ToolDefinition[];
  /**
   * Controls how the model chooses among provided tools.
   */
  toolChoice?: ToolChoice;
  customOptions?: Record<string, unknown>;
  /**
   * Optional sessionId for session-based routing and session pinning.
   */
  sessionId?: string;
  /**
   * Optional userId.
   */
  userId?: string;
  /**
   * Explicit target index, baseUrl string, or EndpointTarget to pin/route this request to.
   */
  pinnedTarget?: number | string | EndpointTarget;
  /**
   * Per-request override for session pinning. Set false to bypass pinning for this specific request.
   */
  pinSession?: boolean;
  /**
   * Per-request override for reasoning/thinking mode (`false` disables, `true` enables, or effort/options).
   */
  reasoning?: ReasoningSetting;
  /**
   * Enable explicit provider prompt caching breakpoints for this request (e.g. Anthropic `cache_control`).
   */
  cacheControl?: boolean;
  /**
   * Optional native structured output format (translated per provider where supported).
   */
  responseFormat?: ResponseFormat;
}

export interface SourceCitation {
  url: string;
  title?: string;
  startIndex?: number;
  endIndex?: number;
}

export interface StreamSearchEvent {
  type: "web_search";
  callId: string;
  status: "in_progress" | "searching" | "completed" | "failed";
  query?: string;
  /** All queries issued by the search call when the provider supplies a list (e.g. `action.queries`). */
  queries?: string[];
  sources?: Array<{ url: string; title?: string }>;
}

export interface ProviderChatResponse {
  content: string;
  role: "assistant";
  /** Optional reasoning/thinking text returned separately from visible content. */
  reasoning?: string;
  /** Optional tool calls requested by the model. */
  toolCalls?: ToolCall[];
  /** Optional provider stop reason (e.g. "stop", "tool_calls", "length"). */
  stopReason?: string;
  /** Optional built-in search lifecycle events recorded during the call (e.g. Responses API `web_search`). */
  searchEvents?: StreamSearchEvent[];
  /** Optional deduplicated source citations returned by provider built-in tools (e.g. `url_citation`). */
  citations?: SourceCitation[];
  /** True when served from `ResponseCache` / `CachedProvider`. */
  cached?: boolean;
  usage?: Usage;
  target?: TargetInfo;
  raw?: unknown;
}

export interface StreamToolEvent {
  type: "call" | "result";
  round: number;
  call: ToolCall;
  /** Stringified tool result (only present when `type === "result"` and succeeded). */
  result?: string;
  /** Error message when tool execution or argument parsing failed. */
  error?: string;
  /** Tool execution duration in milliseconds (only present when `type === "result"`). */
  durationMs?: number;
}

export interface ProviderChunkResponse {
  delta: string;
  reasoning?: string;
  toolCalls?: ToolCall[];
  /** Emitted by `Session.chatStream()` / `Session.stream()` when `autoExecuteTools: true`. */
  toolEvent?: StreamToolEvent;
  /** Emitted by providers supporting built-in search lifecycle events (e.g. OpenAI Responses `web_search`). */
  searchEvent?: StreamSearchEvent;
  /** Deduplicated source citations extracted from provider built-in tool annotations. */
  citations?: SourceCitation[];
  stopReason?: string;
  role?: "assistant";
  done: boolean;
  /** True when replayed from `ResponseCache` / `CachedProvider`. */
  cached?: boolean;
  usage?: Usage;
  target?: TargetInfo;
  raw?: unknown;
}
