import type { IExternalCacheStore } from "../storage/external-cache-store-interface.js";

/**
 * Origin channel for an entry in the public external knowledge cache (`ai_ext_cache_*`).
 */
export type ExternalCacheSourceKind = "web_search" | "tool" | "mcp";

/**
 * Volatility classification determining default soft/hard TTL windows.
 * - `realtime`: Never persisted (live quotes, weather, scores, "today/now").
 * - `short`: Soft 1d / Hard 7d (news, patches, recent events, default for `knowledgeCache: true`).
 * - `medium`: Soft 14d / Hard 90d (docs, APIs, pricing, policies).
 * - `evergreen`: Soft 180d / Hard 365d (historical facts, algorithms, stable concepts).
 */
export type ExternalCacheVolatility = "realtime" | "short" | "medium" | "evergreen";

export type PersistedExternalCacheVolatility = Exclude<ExternalCacheVolatility, "realtime">;

export type ExternalCacheFreshness = "fresh" | "stale" | "expired";

export interface ExternalCacheTtlWindow {
  /** Soft TTL in milliseconds. Fresh inside this window; stale afterward until `hardMs`. */
  softMs: number;
  /** Hard TTL in milliseconds. Excluded from retrieval and eligible for pruning afterward. */
  hardMs: number;
}

const DAY_MS = 86_400_000;

export const DEFAULT_EXTERNAL_CACHE_TTL_MS: Record<ExternalCacheVolatility, ExternalCacheTtlWindow> = {
  realtime: { softMs: 0, hardMs: 0 },
  short: { softMs: 1 * DAY_MS, hardMs: 7 * DAY_MS },
  medium: { softMs: 14 * DAY_MS, hardMs: 90 * DAY_MS },
  evergreen: { softMs: 180 * DAY_MS, hardMs: 365 * DAY_MS },
};

export const DEFAULT_WEB_CACHE_START_TAG = "<<<AI_WEB_CACHE>>>";
export const DEFAULT_WEB_CACHE_END_TAG = "<<<END_AI_WEB_CACHE>>>";

export const DEFAULT_EXTERNAL_CACHE_DEFAULTS = {
  maxEntries: 5000,
  maxResultChars: 16_384,
  prePutLimit: 5,
  prePutMaxTokens: 1200,
  includeStaleInRag: true,
  defaultToolVolatility: "short" as PersistedExternalCacheVolatility,
  urlOverlapMergeThreshold: 0.5,
  maxAliases: 12,
  maxFacts: 12,
  maxSources: 12,
  startTag: DEFAULT_WEB_CACHE_START_TAG,
  endTag: DEFAULT_WEB_CACHE_END_TAG,
} as const;

export interface ExternalCacheSourceRef {
  url: string;
  title?: string;
}

/**
 * Persisted record in the shared public external knowledge cache (`ai_ext_cache_*`).
 */
export interface ExternalCacheEntry {
  id: string;
  sourceKind: ExternalCacheSourceKind;
  sourceName: string;
  /** Deterministic lookup key for exact tool/MCP hit interception. */
  cacheKey?: string;
  /** Normalized canonical query or topic used for matching and deduplication. */
  normalizedQuery: string;
  topic?: string;
  /** Additional query phrasings merged when updating the same topic/URL set. */
  aliases: string[];
  summary: string;
  facts: string[];
  /** Serialized raw return payload for exact tool/MCP replay (never rewritten by an LLM). */
  rawResult?: string;
  sources: ExternalCacheSourceRef[];
  /** Whether this record is indexed for FTS5 pre-put RAG retrieval. */
  indexForRag: boolean;
  volatility: PersistedExternalCacheVolatility;
  publishedAt?: number;
  fetchedAt: number;
  softExpiresAt: number;
  hardExpiresAt: number;
  contentHash: string;
  hitCount: number;
  lastAccessedAt: number;
}

/**
 * Input payload passed to `IExternalCacheStore.upsert()`.
 */
export interface ExternalCacheWriteInput {
  sourceKind: ExternalCacheSourceKind;
  sourceName: string;
  cacheKey?: string;
  normalizedQuery: string;
  topic?: string;
  aliases?: string[];
  summary: string;
  facts?: string[];
  rawResult?: string;
  sources?: ExternalCacheSourceRef[];
  indexForRag?: boolean;
  volatility: PersistedExternalCacheVolatility;
  publishedAt?: number;
  fetchedAt?: number;
  softExpiresAt: number;
  hardExpiresAt: number;
  contentHash: string;
}

export interface ScoredExternalCacheEntry {
  entry: ExternalCacheEntry;
  freshness: ExternalCacheFreshness;
  score: number;
  matchedBy: Array<"fts" | "keyword" | "exact">;
}

export interface ExternalCacheStats {
  entries: number;
  fresh: number;
  stale: number;
  expired: number;
  webSearchEntries: number;
  toolEntries: number;
  mcpEntries: number;
  hasFTS5: boolean;
}

/**
 * Per-tool opt-in caching options attached to `ToolSpec.knowledgeCache`.
 */
export interface ToolKnowledgeCacheOptions {
  /** Explicitly enable or disable caching (defaults to `true` when object is provided). */
  enabled?: boolean;
  /** Volatility tier used when `ttlMs`/`softTtlMs` are not explicitly specified (default: `"short"`). */
  volatility?: ExternalCacheVolatility;
  /**
   * Explicit hard TTL in milliseconds.
   * If `softTtlMs` is omitted, both soft and hard TTL default to `ttlMs` for predictable expiry.
   */
  ttlMs?: number;
  /** Optional soft TTL in milliseconds (fresh until `softTtlMs`, stale until `ttlMs`/`hardMs`). */
  softTtlMs?: number;
  /** Whether to also index the result in FTS5 for cross-query pre-put RAG (default: `true`). */
  indexForRag?: boolean;
  /** Custom deterministic cache key generator derived from tool arguments. */
  keyFn?: (args: Record<string, unknown>) => string;
  /** Optional predicate allowing callers to skip caching empty/undesirable results. */
  shouldCache?: (result: unknown, args: Record<string, unknown>) => boolean;
  /** Maximum serialized character count stored per tool result (default: `16384`). */
  maxResultChars?: number;
  /** Optional logical topic label attached to RAG entries. */
  topic?: string;
  /** Optional formatter producing clean summary/facts/sources for RAG indexing. */
  extractSummary?: (
    result: unknown,
    args: Record<string, unknown>
  ) =>
    | string
    | {
        summary: string;
        facts?: string[];
        sources?: ExternalCacheSourceRef[];
        publishedAt?: number;
      };
}

/**
 * MCP-server-level caching configuration supporting defaults and per-tool overrides.
 */
export interface McpKnowledgeCacheOptions {
  /** Default caching policy applied to all tools exposed by this MCP server. */
  default?: boolean | ToolKnowledgeCacheOptions;
  /** Per-original-tool-name overrides (set `false` to explicitly exclude realtime/mutating tools). */
  perTool?: Record<string, boolean | ToolKnowledgeCacheOptions>;
}

/**
 * Boundary tags used for inline zero-leak `<<<AI_WEB_CACHE>>>` extraction.
 */
export interface WebCacheBoundaryTags {
  startTag?: string;
  endTag?: string;
  nonce?: string;
}

/**
 * Per-session external cache options (`SessionOptions.webCache`).
 */
export interface SessionExternalCacheOptions {
  enabled?: boolean;
  /** Automatically pre-put matching fresh/stale entries into ephemeral context (default: `true`). */
  prePut?: boolean;
  /** Max cached entries injected per turn (default: `5`). */
  limit?: number;
  /** Max token budget for `<retrieved_external_cache>` injection (default: `1200`). */
  maxTokens?: number;
  /** Include stale entries marked `[stale]` so the model decides whether to refresh (default: `true`). */
  includeStale?: boolean;
  /** Enable inline `<<<AI_WEB_CACHE>>>` extraction after `web_search` turns (default: `true`). */
  inlineExtract?: boolean;
  /** Custom inline extraction boundary tags. */
  boundaryTags?: WebCacheBoundaryTags;
  /** Extra instructions appended to the inline web-cache extraction prompt. */
  customExtractRules?: string;
  /** Filter pre-put entries to specific origin kinds. */
  sourceKinds?: ExternalCacheSourceKind[];
  /** Override soft/hard TTL windows per volatility tier. */
  ttlOverrides?: Partial<Record<PersistedExternalCacheVolatility, ExternalCacheTtlWindow>>;
  /**
   * Disable `ResponseCache` when inline web-cache extraction is active so hidden blocks
   * are never replayed or leaked through cached responses (default: `true`).
   */
  noCache?: boolean;
}

/**
 * Optional hook to enrich a verified `web_search` URL with fetched text/metadata (disabled by default).
 */
export type ExternalCacheEnrichSourceFn = (
  url: string
) => Promise<{
  content?: string;
  title?: string;
  publishedAt?: number;
} | null>;

/**
 * Client-level public external knowledge cache configuration (`AIClientOptions.externalCache` / `KnowledgeConfig.cache`).
 */
export interface ExternalCacheConfig {
  enabled?: boolean;
  /** Custom `IExternalCacheStore` implementation (defaults to `SQLiteExternalCacheStore` or `InMemoryExternalCacheStore`). */
  store?: IExternalCacheStore;
  /** Optional dedicated SQLite database path for hard file-level isolation. */
  cacheDbPath?: string;
  /** Optional SQLite FTS5 tokenizer (`"unicode61"` default, or `"trigram"`). */
  tokenizer?: "unicode61" | "trigram";
  /** Maximum number of entries kept before oldest/least-used entries are pruned (default: `5000`). */
  maxEntries?: number;
  /** Maximum serialized characters stored for tool/MCP payloads (default: `16384`). */
  maxResultChars?: number;
  /** Default pre-put RAG limit (default: `5`). */
  defaultLimit?: number;
  /** Default pre-put RAG token budget (default: `1200`). */
  defaultMaxTokens?: number;
  /** Whether stale entries are returned for pre-put RAG by default (default: `true`). */
  includeStale?: boolean;
  /** Override soft/hard TTL windows per volatility tier. */
  ttlOverrides?: Partial<Record<PersistedExternalCacheVolatility, ExternalCacheTtlWindow>>;
  /** Optional future enrichment hook for verified URLs (never called unless explicitly configured). */
  enrichSource?: ExternalCacheEnrichSourceFn;
}

/**
 * Options for `client.knowledge.cache.createTool()`.
 */
export interface ExternalCacheToolOptions {
  /** Exposed tool name (default: `"query_external_cache"`). */
  name?: string;
  /** Optional custom tool description. */
  description?: string;
  limit?: number;
  maxTokens?: number;
  includeStale?: boolean;
  sourceKinds?: ExternalCacheSourceKind[];
}

/**
 * Parsed candidate emitted by the model inside `<<<AI_WEB_CACHE>>>...<<<END_AI_WEB_CACHE>>>`.
 */
export interface ExtractedWebCachePayload {
  topic?: string;
  queries?: string[];
  summary: string;
  facts?: string[];
  volatility?: ExternalCacheVolatility;
  publishedAt?: string | number | null;
  sources?: string[];
  isPublic?: boolean;
}
