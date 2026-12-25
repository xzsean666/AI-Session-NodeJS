import {
  DEFAULT_EXTERNAL_CACHE_DEFAULTS,
  type ExternalCacheEntry,
  type ExternalCacheFreshness,
  type ExternalCacheSourceKind,
  type ExternalCacheStats,
  type ExternalCacheWriteInput,
  type ScoredExternalCacheEntry,
} from "../types/external-cache.js";
import {
  areEntriesCompatibleForMerge,
  computeExternalCacheRelevance,
  computeUrlOverlap,
  dedupeSources,
  generateExternalCacheId,
  getExternalCacheFreshness,
  mergeAliases,
  normalizeCacheQuery,
} from "../knowledge/external-cache-utils.js";
import type { IExternalCacheStore } from "./external-cache-store-interface.js";

function cloneEntry(entry: ExternalCacheEntry): ExternalCacheEntry {
  return {
    ...entry,
    aliases: [...entry.aliases],
    facts: [...entry.facts],
    sources: entry.sources.map((s) => ({ ...s })),
  };
}

/**
 * Pure runtime-agnostic in-memory implementation of `IExternalCacheStore`
 * (zero `node:*` imports; ideal for `ai-session/core` and unit tests).
 */
export class InMemoryExternalCacheStore implements IExternalCacheStore {
  private readonly entries = new Map<string, ExternalCacheEntry>();
  private readonly cacheKeyIndex = new Map<string, string>();

  init(): void {}

  close(): void {}

  private findMergeTarget(input: ExternalCacheWriteInput): ExternalCacheEntry | undefined {
    if (input.cacheKey) {
      const existingId = this.cacheKeyIndex.get(input.cacheKey);
      if (existingId) {
        return this.entries.get(existingId);
      }
      return undefined;
    }

    const normQuery = normalizeCacheQuery(input.normalizedQuery);
    const normTopic = input.topic ? normalizeCacheQuery(input.topic) : "";
    const inputSources = input.sources ?? [];

    let best: ExternalCacheEntry | undefined;
    let bestOverlap = 0;

    for (const candidate of this.entries.values()) {
      if (candidate.sourceKind !== input.sourceKind) continue;
      if (candidate.cacheKey) continue;

      if (normQuery && candidate.normalizedQuery === normQuery) {
        if (areEntriesCompatibleForMerge(candidate, { ...input, normalizedQuery: normQuery, aliases: input.aliases ?? [] })) {
          return candidate;
        }
      }
      if (normTopic && candidate.topic && normalizeCacheQuery(candidate.topic) === normTopic) {
        if (areEntriesCompatibleForMerge(candidate, { ...input, normalizedQuery: normQuery, aliases: input.aliases ?? [] })) {
          return candidate;
        }
      }
      if (inputSources.length > 0 && candidate.sources.length > 0) {
        const overlap = computeUrlOverlap(candidate.sources, inputSources);
        if (
          overlap >= DEFAULT_EXTERNAL_CACHE_DEFAULTS.urlOverlapMergeThreshold &&
          overlap > bestOverlap &&
          areEntriesCompatibleForMerge(candidate, { ...input, normalizedQuery: normQuery, aliases: input.aliases ?? [] })
        ) {
          best = candidate;
          bestOverlap = overlap;
        }
      }
    }

    return best;
  }

  upsert(input: ExternalCacheWriteInput): ExternalCacheEntry {
    const fetchedAt = input.fetchedAt ?? Date.now();
    const normQuery = normalizeCacheQuery(input.normalizedQuery) || input.sourceName;
    const sources = dedupeSources(input.sources);
    const facts = (input.facts ?? [])
      .map((f) => f.trim())
      .filter(Boolean)
      .slice(0, DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxFacts);

    const existing = this.findMergeTarget(input);
    if (existing) {
      if (existing.cacheKey && existing.cacheKey !== input.cacheKey) {
        this.cacheKeyIndex.delete(existing.cacheKey);
      }
      const mergedAliases = mergeAliases(
        existing.aliases,
        [existing.normalizedQuery, ...(input.aliases ?? [])],
        normQuery
      );
      const updated: ExternalCacheEntry = {
        ...existing,
        sourceName: input.sourceName,
        cacheKey: input.cacheKey,
        normalizedQuery: normQuery,
        topic: input.topic ?? existing.topic,
        subject: input.subject ?? existing.subject,
        aliases: mergedAliases,
        summary: input.summary,
        facts,
        rawResult: input.rawResult,
        sources: sources.length > 0 ? sources : existing.sources,
        indexForRag: input.indexForRag ?? existing.indexForRag,
        volatility: input.volatility,
        publishedAt: input.publishedAt ?? existing.publishedAt,
        fetchedAt,
        softExpiresAt: input.softExpiresAt,
        hardExpiresAt: input.hardExpiresAt,
        contentHash: input.contentHash,
        lastAccessedAt: fetchedAt,
      };
      this.entries.set(updated.id, updated);
      if (updated.cacheKey) {
        this.cacheKeyIndex.set(updated.cacheKey, updated.id);
      }
      return cloneEntry(updated);
    }

    const entry: ExternalCacheEntry = {
      id: generateExternalCacheId(),
      sourceKind: input.sourceKind,
      sourceName: input.sourceName,
      cacheKey: input.cacheKey,
      normalizedQuery: normQuery,
      topic: input.topic,
      subject: input.subject,
      aliases: mergeAliases([], input.aliases ?? [], normQuery),
      summary: input.summary,
      facts,
      rawResult: input.rawResult,
      sources,
      indexForRag: input.indexForRag ?? true,
      volatility: input.volatility,
      publishedAt: input.publishedAt,
      fetchedAt,
      softExpiresAt: input.softExpiresAt,
      hardExpiresAt: input.hardExpiresAt,
      contentHash: input.contentHash,
      hitCount: 0,
      lastAccessedAt: fetchedAt,
    };

    this.entries.set(entry.id, entry);
    if (entry.cacheKey) {
      this.cacheKeyIndex.set(entry.cacheKey, entry.id);
    }
    return cloneEntry(entry);
  }

  getByCacheKey(
    cacheKey: string,
    options?: { now?: number; includeExpired?: boolean; touch?: boolean }
  ): { entry: ExternalCacheEntry; freshness: ExternalCacheFreshness } | null {
    const id = this.cacheKeyIndex.get(cacheKey);
    if (!id) return null;
    const entry = this.entries.get(id);
    if (!entry) return null;

    const now = options?.now ?? Date.now();
    const freshness = getExternalCacheFreshness(entry, now);
    if (freshness === "expired" && !options?.includeExpired) {
      return null;
    }

    if (options?.touch !== false) {
      entry.hitCount += 1;
      entry.lastAccessedAt = now;
    }
    return { entry: cloneEntry(entry), freshness };
  }

  search(options: {
    query: string;
    limit: number;
    now?: number;
    includeStale?: boolean;
    sourceKinds?: ExternalCacheSourceKind[];
    ragOnly?: boolean;
  }): ScoredExternalCacheEntry[] {
    const now = options.now ?? Date.now();
    const includeStale = options.includeStale ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.includeStaleInRag;
    const ragOnly = options.ragOnly ?? true;
    const kindSet = options.sourceKinds?.length ? new Set(options.sourceKinds) : undefined;
    const limit = Math.max(1, options.limit);

    const scored: ScoredExternalCacheEntry[] = [];
    for (const entry of this.entries.values()) {
      if (ragOnly && !entry.indexForRag) continue;
      if (kindSet && !kindSet.has(entry.sourceKind)) continue;

      const freshness = getExternalCacheFreshness(entry, now);
      if (freshness === "expired") continue;
      if (freshness === "stale" && !includeStale) continue;

      const rel = computeExternalCacheRelevance(entry, options.query);
      if (rel.score <= 0) continue;

      // Unified [0, 1] scale matching SQLiteExternalCacheStore
      const freshnessFactor = freshness === "fresh" ? 1.0 : 0.8;
      scored.push({
        entry: cloneEntry(entry),
        freshness,
        score: rel.score * freshnessFactor,
        matchedBy: rel.exactHit ? ["exact", "keyword"] : ["keyword"],
      });
    }

    scored.sort((a, b) => b.score - a.score || b.entry.fetchedAt - a.entry.fetchedAt);
    const top = scored.slice(0, limit);
    for (const item of top) {
      const live = this.entries.get(item.entry.id);
      if (live) {
        live.hitCount += 1;
        live.lastAccessedAt = now;
        item.entry.hitCount = live.hitCount;
        item.entry.lastAccessedAt = live.lastAccessedAt;
      }
    }
    return top;
  }

  getById(id: string): ExternalCacheEntry | null {
    const entry = this.entries.get(id);
    return entry ? cloneEntry(entry) : null;
  }

  delete(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    if (entry.cacheKey) {
      this.cacheKeyIndex.delete(entry.cacheKey);
    }
    return true;
  }

  clear(): number {
    const count = this.entries.size;
    this.entries.clear();
    this.cacheKeyIndex.clear();
    return count;
  }

  prune(options?: { now?: number; maxEntries?: number }): number {
    const now = options?.now ?? Date.now();
    let removed = 0;

    for (const [id, entry] of this.entries.entries()) {
      if (entry.hardExpiresAt <= now) {
        this.delete(id);
        removed++;
      }
    }

    const maxEntries = options?.maxEntries;
    if (maxEntries !== undefined && maxEntries >= 0 && this.entries.size > maxEntries) {
      const sorted = Array.from(this.entries.values()).sort(
        (a, b) => a.lastAccessedAt - b.lastAccessedAt || a.fetchedAt - b.fetchedAt
      );
      const excess = this.entries.size - maxEntries;
      for (let i = 0; i < excess; i++) {
        if (this.delete(sorted[i].id)) {
          removed++;
        }
      }
    }

    return removed;
  }

  getStats(now: number = Date.now()): ExternalCacheStats {
    let fresh = 0;
    let stale = 0;
    let expired = 0;
    let webSearchEntries = 0;
    let toolEntries = 0;
    let mcpEntries = 0;

    for (const entry of this.entries.values()) {
      const freshness = getExternalCacheFreshness(entry, now);
      if (freshness === "fresh") fresh++;
      else if (freshness === "stale") stale++;
      else expired++;

      if (entry.sourceKind === "web_search") webSearchEntries++;
      else if (entry.sourceKind === "tool") toolEntries++;
      else mcpEntries++;
    }

    return {
      entries: this.entries.size,
      fresh,
      stale,
      expired,
      webSearchEntries,
      toolEntries,
      mcpEntries,
      hasFTS5: false,
    };
  }
}
