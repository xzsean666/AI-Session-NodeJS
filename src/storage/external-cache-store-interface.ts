import type {
  ExternalCacheEntry,
  ExternalCacheFreshness,
  ExternalCacheSourceKind,
  ExternalCacheStats,
  ExternalCacheWriteInput,
  ScoredExternalCacheEntry,
} from "../types/external-cache.js";

/**
 * Runtime-agnostic storage contract for the unified public external knowledge cache pool
 * (`ai_ext_cache_*`), shared across explicit opt-in Tool/MCP results and verified `web_search` entries.
 *
 * Implementations MUST stay physically isolated from `ai_kb_*`, `ai_tag_kb_*`, and `ai_memories_*`.
 */
export interface IExternalCacheStore {
  init(): Promise<void> | void;
  close(): Promise<void> | void;

  /**
   * Inserts or merges/overwrites an entry.
   * Merge rules:
   * 1. Exact `cacheKey` match overwrites in place.
   * 2. Otherwise, for entries in the same `sourceKind`, matching `normalizedQuery`, `topic`,
   *    or high source URL Jaccard overlap (>= 0.5) overwrites the existing entry and merges aliases.
   */
  upsert(input: ExternalCacheWriteInput): ExternalCacheEntry;

  /**
   * Exact lookup by deterministic tool/MCP cache key.
   * By default excludes expired entries and increments `hitCount`/`lastAccessedAt`.
   */
  getByCacheKey(
    cacheKey: string,
    options?: {
      now?: number;
      includeExpired?: boolean;
      touch?: boolean;
    }
  ): { entry: ExternalCacheEntry; freshness: ExternalCacheFreshness } | null;

  /**
   * Ranked search over cached entries for pre-put RAG or `query_external_cache`.
   */
  search(options: {
    query: string;
    limit: number;
    now?: number;
    includeStale?: boolean;
    sourceKinds?: ExternalCacheSourceKind[];
    ragOnly?: boolean;
  }): ScoredExternalCacheEntry[];

  getById(id: string): ExternalCacheEntry | null;
  delete(id: string): boolean;
  clear(): number;

  /**
   * Removes hard-expired entries and trims oldest/least-recently-accessed entries beyond `maxEntries`.
   */
  prune(options?: { now?: number; maxEntries?: number }): number;

  getStats(now?: number): ExternalCacheStats;
}
