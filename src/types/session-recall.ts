import type { IProvider } from "../provider/provider.js";
import type { ISessionRecallStore } from "../storage/session-recall-store-interface.js";
import type { SQLiteFtsTokenizer } from "../storage/sqlite-utils.js";
import type { ToolSpec } from "./session.js";
import type { Logger } from "./telemetry.js";
import type { KnowledgeVectorSearchFn } from "./knowledge.js";

export type SessionRecallSourceTag = "explicit" | "semantic" | "recent";

export interface SessionRecallSummaryConfig {
  /**
   * Enable low-frequency, debounced, delta-gated async LLM `recallSummary` generation.
   * Defaults to `true` when `sessionRecall` is enabled.
   * Short sessions (< `minTurns` or < `minTotalChars`) always use zero-cost local fallbacks.
   */
  enabled?: boolean;
  /** Optional dedicated fast/cheap provider; defaults to `AIClient`'s provider. */
  provider?: IProvider;
  /** Minimum user+assistant turns before calling the LLM. Default: `2`. */
  minTurns?: number;
  /** Minimum total visible character count before calling the LLM. Default: `400`. */
  minTotalChars?: number;
  /** Minimum new turns since the last LLM summary before regenerating. Default: `3`. */
  minNewTurns?: number;
  /** Minimum elapsed ms between LLM summary regenerations for the same session. Default: `60000`. */
  cooldownMs?: number;
  /** Debounce delay (ms) to coalesce rapid consecutive turns. Default: `15000`. */
  debounceMs?: number;
  /** Hard cap on input characters sent to the summarizer. Default: `2400`. */
  maxInputChars?: number;
  /** Hard cap on summarizer output tokens. Default: `180`. */
  maxOutputTokens?: number;
  /** Max length of persisted summary string (chars). Default: `120`. */
  maxSummaryLength?: number;
  /** Max extracted keywords per session. Default: `6`. */
  maxKeywords?: number;
  /** Optional custom summarizer instruction appended to the default anti-echo-chamber rules. */
  customInstructions?: string;
}

export interface SessionRecallVectorConfig {
  /** Enable remote vector indexing & hybrid search (fail-open). Default: `true` when configured. */
  enabled?: boolean;
  /** Dedicated namespace isolating session vectors from regular KB/RAG vectors. */
  namespace?: string;
  /** Minimum cosine similarity score for vector hits. Default: `0.3`. */
  minScore?: number;
  /** Optional custom vector search function (used when not wired via `keywordExpand`). */
  vectorSearch?: KnowledgeVectorSearchFn;
  /** Sync chunks to remote vector store on session updates. Default: `true`. */
  syncVectors?: boolean;
  /** Include a compact second chunk with recent visible Q&A turns on longer sessions. Default: `true`. */
  includeRecentChunk?: boolean;
}

export interface SessionRecallScoringConfig {
  /** Weight for relevance (BM25 / FTS5 / vector RRF) in query mode. Default: `0.60`. */
  relevanceWeight?: number;
  /** Weight for recency decay in query mode. Default: `0.25`. */
  recencyWeight?: number;
  /** Weight for salience (pinned + turns) in query mode. Default: `0.15`. */
  salienceWeight?: number;
  /** Weight for recency decay in recent (no-query) mode. Default: `0.75`. */
  recentModeRecencyWeight?: number;
  /** Weight for salience in recent (no-query) mode. Default: `0.25`. */
  recentModeSalienceWeight?: number;
  /** Exponential recency decay half-life in days. Default: `7`. */
  halfLifeDays?: number;
  /** Minimum recency floor so very old highly-relevant sessions aren't zeroed out. Default: `0.1`. */
  recencyFloor?: number;
  /** Additive salience bonus for pinned sessions (before clamping to 1). Default: `0.35`. */
  pinnedBoost?: number;
  /** Per-channel score multipliers keyed by session metadata channel field value. */
  channelWeights?: Record<string, number>;
  /** Metadata key holding channel/kind label (e.g. `"chatKind"` or `"channel"`). Default: `"channel"`. */
  channelMetadataKey?: string;
}

export interface SessionRecallHooks {
  onSummaryGenerated?: (event: {
    userId: string;
    sessionId: string;
    source: "llm" | "context_summary" | "skipped";
    reason?: string;
    turnCount: number;
    durationMs: number;
  }) => void;
  onSearch?: (event: {
    userId: string;
    query: string;
    mode: "query" | "recent";
    resultCount: number;
    usedVector: boolean;
    durationMs: number;
  }) => void;
  onError?: (event: {
    stage: "index" | "summary" | "vector_sync" | "search" | "delete" | "read_context";
    userId?: string;
    sessionId?: string;
    error: unknown;
  }) => void;
}

export interface SessionRecallConfig {
  enabled?: boolean;
  /** Custom store implementing `ISessionRecallStore`. */
  store?: ISessionRecallStore;
  /** Optional standalone SQLite path (defaults to sharing `SQLiteStorage`'s DB connection). */
  dbPath?: string;
  /** SQLite FTS5 tokenizer (`"unicode61"` default or `"trigram"`). */
  tokenizer?: SQLiteFtsTokenizer;
  /** Minimum score threshold to include a session in query-mode results. Default: `0.25`. */
  minScore?: number;
  /**
   * High-confidence threshold required to auto-prefill a session's body excerpt in
   * `buildPrefillContext()` without an explicit `relatedSessionIds` hint. Default: `0.72`.
   */
  highConfidenceThreshold?: number;
  /** Max items in `<session_recall_index>`. Default: `5`. */
  maxIndexItems?: number;
  /** Max token budget for `<session_recall_index>`. Default: `350`. */
  maxIndexTokens?: number;
  /** Max sessions whose body excerpts may be auto-prefilled in `<session_recall_prefill>`. Default: `2`. */
  maxPrefillSessions?: number;
  /** Max token budget for `<session_recall_prefill>`. Default: `800`. */
  maxPrefillTokens?: number;
  /** Hard token cap for `read_session_context` tool / `getContext()`. Default: `1200`. */
  maxContextTokens?: number;
  /** Minimum meaningful user characters to avoid greeting-only sessions occupying recent slots. Default: `6`. */
  minMeaningfulUserChars?: number;
  summary?: boolean | SessionRecallSummaryConfig;
  vector?: boolean | SessionRecallVectorConfig;
  scoring?: SessionRecallScoringConfig;
  hooks?: SessionRecallHooks;
  logger?: Logger;
}

export interface SessionRecallEntry {
  userId: string;
  sessionId: string;
  title: string;
  /** Short 1-line summary (LLM `recallSummary`, reused `ContextManager.summary`, or local fallback). */
  summary: string;
  summarySource: "llm" | "context_summary" | "fallback";
  keywords: string[];
  channel?: string;
  pinned: boolean;
  visibleMessageCount: number;
  turnCount: number;
  totalVisibleChars: number;
  meaningful: boolean;
  firstUserText: string;
  lastVisibleText: string;
  /** Indexed visible text (user + assistant only; no `system` / raw `tool` JSON). */
  searchText: string;
  /** Turn count at the time the last LLM summary was generated. */
  summaryTurnCount: number;
  /** Epoch ms when the last LLM summary was generated. */
  summaryUpdatedAt: number;
  /** Fingerprint of visible text used to skip redundant LLM summaries and vector upserts. */
  contentHash: string;
  /** Fingerprint of the last content hash synced to remote vector search. */
  vectorHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionRecallSearchOptions {
  /** Topic/keyword query. When omitted or greeting-only, runs in `recent` mode. */
  query?: string;
  /** Max sessions to return. Default: `5`. */
  limit?: number;
  /** Optional lower timestamp bound (epoch ms on `updatedAt`). */
  after?: number;
  /** Optional upper timestamp bound (epoch ms on `updatedAt`). */
  before?: number;
  /** Session IDs to exclude (e.g. the current active sessionId). */
  excludeSessionIds?: string[];
  /** Optional metadata channel filter (only include these channels when specified). */
  channels?: string[];
  /** Exclude sessions with these channel labels. */
  excludeChannels?: string[];
  /** Override minimum score in query mode. */
  minScore?: number;
  /** Override channel weight multipliers. */
  channelWeights?: Record<string, number>;
  /** Custom score boost hook (fail-open). */
  scoreBoost?: (entry: SessionRecallEntry) => number;
  /** Exclude non-meaningful / empty sessions. Default: `true`. */
  excludeEmpty?: boolean;
  /** Skip remote vector search for this call. Default: `false`. */
  skipVector?: boolean;
}

export interface SessionRecallResult {
  entry: SessionRecallEntry;
  score: number;
  relevanceScore: number;
  recencyScore: number;
  salienceScore: number;
  source: SessionRecallSourceTag;
  snippet?: string;
}

export interface SessionRecallGetContextOptions {
  /** Optional query to prioritize matching turns alongside the summary and most recent turns. */
  query?: string;
  /** Hard token cap for returned context. Default: `1200`. */
  maxTokens?: number;
  /** Number of most recent visible messages to always try to keep. Default: `6`. */
  recentMessages?: number;
}

export interface SessionRecallContextResult {
  userId: string;
  sessionId: string;
  title: string;
  summary: string;
  summarySource: SessionRecallEntry["summarySource"];
  channel?: string;
  pinned: boolean;
  turnCount: number;
  createdAt: number;
  updatedAt: number;
  context: string;
  tokens: number;
  truncated: boolean;
}

export interface SessionRecallPrefillOptions {
  /** Caller-supplied related session IDs (always prioritized & tagged `explicit`, strictly user-scoped). */
  relatedSessionIds?: string[];
  /** Session IDs to exclude (e.g. current session). */
  excludeSessionIds?: string[];
  /** Optional channel filter. */
  channels?: string[];
  /** Override channel weight multipliers. */
  channelWeights?: Record<string, number>;
  maxIndexItems?: number;
  maxIndexTokens?: number;
  maxPrefillSessions?: number;
  maxPrefillTokens?: number;
  highConfidenceThreshold?: number;
  minScore?: number;
  skipVector?: boolean;
}

export interface ReferencedSessionInfo {
  sessionId: string;
  title: string;
  source: SessionRecallSourceTag;
  channel?: string;
  pinned: boolean;
  score: number;
  loadedBody: boolean;
}

export interface SessionRecallPrefillResult {
  /** Formatted `<session_recall_index>` XML block (empty string when none). */
  indexBlock: string;
  /** Formatted `<session_recall_prefill>` XML block (empty string when none qualify). */
  prefillBlock: string;
  /** Combined non-empty XML context ready to inject. */
  combinedContext: string;
  indexTokens: number;
  prefillTokens: number;
  referenced: ReferencedSessionInfo[];
}

export interface SessionRecallToolOptions {
  /** Server-verified userId bound strictly in the tool closure (never exposed in JSON schema). */
  userId: string;
  /** Current sessionId excluded automatically from search and read tools. */
  excludeSessionIds?: string[];
  /** Optional channel filter. */
  channels?: string[];
  /** Override channel weight multipliers. */
  channelWeights?: Record<string, number>;
  /** Tool name for search/recent. Default: `"search_sessions"`. */
  searchToolName?: string;
  /** Tool name for reading a session's compressed context. Default: `"read_session_context"`. */
  readToolName?: string;
  /** Max search results per call. Default: `5`. */
  defaultLimit?: number;
  /** Max tokens returned by `read_session_context`. Default: `1200`. */
  maxContextTokens?: number;
}

export interface SessionRecallStats {
  entries: number;
  meaningfulEntries: number;
  llmSummarizedEntries: number;
  hasFTS5: boolean;
  vectorEnabled: boolean;
  pendingSummaries: number;
}

export interface SessionRecallToolsPair {
  searchTool: ToolSpec;
  readTool: ToolSpec;
  tools: ToolSpec[];
}

export const DEFAULT_SESSION_RECALL_DEFAULTS = {
  minScore: 0.25,
  highConfidenceThreshold: 0.72,
  maxIndexItems: 5,
  maxIndexTokens: 350,
  maxPrefillSessions: 2,
  maxPrefillTokens: 800,
  maxContextTokens: 1200,
  minMeaningfulUserChars: 6,
  summary: {
    enabled: true,
    minTurns: 2,
    minTotalChars: 400,
    minNewTurns: 3,
    cooldownMs: 60_000,
    debounceMs: 15_000,
    maxInputChars: 2400,
    maxOutputTokens: 180,
    maxSummaryLength: 120,
    maxKeywords: 6,
  },
  scoring: {
    relevanceWeight: 0.6,
    recencyWeight: 0.25,
    salienceWeight: 0.15,
    recentModeRecencyWeight: 0.75,
    recentModeSalienceWeight: 0.25,
    halfLifeDays: 7,
    recencyFloor: 0.1,
    pinnedBoost: 0.35,
    channelMetadataKey: "channel",
  },
} as const;
