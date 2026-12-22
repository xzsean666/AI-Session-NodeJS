function generateMemoryId(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `mem_${globalThis.crypto.randomUUID()}`;
  }
  return `mem_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

import { extractQueryKeywords, normalizeKeywords } from "../memory/tag-utils.js";
import type {
  KeywordDocFrequencyResult,
  MemoryEvent,
  MemoryEventAction,
  MemoryListFilter,
  MemoryRecord,
  MemoryRecordInput,
  MemoryRecordPatch,
  MemoryStats,
  MemoryTagSummary,
} from "../types/memory.js";
import type {
  IMemoryStorage,
  MemoryFTSQueryHit,
  MemoryFTSQueryOptions,
  MemoryKeywordQueryHit,
  MemoryKeywordQueryOptions,
  MemoryPruneResult,
} from "./memory-storage-interface.js";

function cloneRecord(record: MemoryRecord): MemoryRecord {
  return structuredClone(record);
}

/**
 * Pure in-memory `IMemoryStorage` implementation.
 * Zero external or Node-only dependencies — suitable for unit tests, Node < 22.5,
 * and Cloudflare Workers fallback environments.
 */
export class InMemoryMemoryStorage implements IMemoryStorage {
  private readonly records = new Map<string, MemoryRecord>();
  private readonly events = new Map<string, MemoryEvent[]>();
  private nextEventId = 1;

  init(): void {
    // Nothing to initialize
  }

  save(input: MemoryRecordInput): MemoryRecord {
    const now = Date.now();
    const id = input.id ?? generateMemoryId();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;

    // Enforce idempotency on (scope, sourceMsgId, contentHash) matching SQLite unique index
    if (input.sourceMsgId) {
      const dup = this.findBySourceMessage(input.scope, input.sourceMsgId, input.contentHash);
      if (dup) {
        throw new Error(
          `UNIQUE constraint failed: duplicate (scope=${input.scope}, sourceMsgId=${input.sourceMsgId}, contentHash=${input.contentHash})`
        );
      }
    }

    const record: MemoryRecord = {
      id,
      scope: input.scope,
      tags: Array.from(new Set(input.tags.filter(Boolean))).sort(),
      summary: input.summary,
      kind: input.kind ?? "fact",
      importance: Math.max(0, Math.min(1, input.importance ?? 0.5)),
      pinned: Boolean(input.pinned),
      status: input.status ?? "active",
      supersedesId: input.supersedesId,
      contentHash: input.contentHash,
      tokens: input.tokens,
      sourceUserId: input.sourceUserId,
      sourceSessionId: input.sourceSessionId,
      sourceMsgId: input.sourceMsgId,
      keywords: normalizeKeywords(input.keywords, {
        minLength: 2,
        maxLength: 32,
        maxCount: 32,
      }),
      metadata: input.metadata ? structuredClone(input.metadata) : undefined,
      hitCount: 0,
      lastAccessedAt: undefined,
      expiresAt: input.expiresAt,
      createdAt,
      updatedAt,
    };

    this.records.set(id, record);
    return cloneRecord(record);
  }

  getById(id: string): MemoryRecord | null {
    const rec = this.records.get(id);
    return rec ? cloneRecord(rec) : null;
  }

  update(id: string, patch: MemoryRecordPatch): MemoryRecord | null {
    const existing = this.records.get(id);
    if (!existing) return null;

    const updated: MemoryRecord = {
      ...existing,
      summary: patch.summary ?? existing.summary,
      kind: patch.kind ?? existing.kind,
      importance:
        patch.importance !== undefined ? Math.max(0, Math.min(1, patch.importance)) : existing.importance,
      pinned: patch.pinned ?? existing.pinned,
      status: patch.status ?? existing.status,
      supersedesId: patch.supersedesId !== undefined ? patch.supersedesId : existing.supersedesId,
      contentHash: patch.contentHash ?? existing.contentHash,
      tokens: patch.tokens ?? existing.tokens,
      keywords: patch.keywords
        ? normalizeKeywords(patch.keywords, { minLength: 2, maxLength: 32, maxCount: 32 })
        : existing.keywords,
      tags: patch.tags
        ? Array.from(new Set(patch.tags.filter(Boolean))).sort()
        : existing.tags,
      metadata: patch.metadata !== undefined ? structuredClone(patch.metadata) : existing.metadata,
      expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
      updatedAt: patch.updatedAt ?? Date.now(),
    };

    this.records.set(id, updated);
    return cloneRecord(updated);
  }

  delete(id: string, hardDelete: boolean = false): boolean {
    const existing = this.records.get(id);
    if (!existing) return false;

    if (hardDelete) {
      return this.records.delete(id);
    }

    existing.status = "deleted";
    existing.updatedAt = Date.now();
    return true;
  }

  findByContentHash(scope: string, contentHash: string): MemoryRecord | null {
    let best: MemoryRecord | null = null;
    for (const rec of this.records.values()) {
      if (rec.scope === scope && rec.contentHash === contentHash && rec.status === "active") {
        if (!best || rec.createdAt > best.createdAt) {
          best = rec;
        }
      }
    }
    return best ? cloneRecord(best) : null;
  }

  findBySourceMessage(scope: string, sourceMsgId: string, contentHash?: string): MemoryRecord | null {
    let best: MemoryRecord | null = null;
    for (const rec of this.records.values()) {
      if (rec.scope !== scope || rec.sourceMsgId !== sourceMsgId) continue;
      if (contentHash && rec.contentHash !== contentHash) continue;
      if (!best || rec.createdAt > best.createdAt) {
        best = rec;
      }
    }
    return best ? cloneRecord(best) : null;
  }

  queryByKeywords(options: MemoryKeywordQueryOptions): MemoryKeywordQueryHit[] {
    const { scope, tags, keywords } = options;
    if (!tags.length || !keywords.length) return [];

    const uniqueKeywords = Array.from(new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)));
    const tagSet = new Set(tags);
    const limit = options.limit ?? 80;
    const matchMode = options.matchMode ?? "any";
    const now = options.now ?? Date.now();
    const cutoff = options.lookbackDays !== undefined
      ? now - options.lookbackDays * 86400_000
      : undefined;

    const hits: MemoryKeywordQueryHit[] = [];

    const sorted = Array.from(this.records.values()).sort((a, b) => b.createdAt - a.createdAt);

    for (const rec of sorted) {
      if (rec.scope !== scope || rec.status !== "active") continue;
      if (rec.expiresAt !== undefined && rec.expiresAt <= now) continue;
      if (cutoff !== undefined && rec.createdAt < cutoff) continue;
      if (!rec.tags.some((t) => tagSet.has(t))) continue;

      const matchedKeywords: string[] = [];
      let exactMatches = 0;
      let prefixMatches = 0;

      for (const qk of uniqueKeywords) {
        if (rec.keywords.includes(qk)) {
          matchedKeywords.push(qk);
          exactMatches++;
        } else if (qk.length >= 2 && rec.keywords.some((rk) => rk.startsWith(qk))) {
          matchedKeywords.push(qk);
          prefixMatches++;
        }
      }

      if (matchMode === "all" && matchedKeywords.length < uniqueKeywords.length) {
        continue;
      }

      if (matchedKeywords.length > 0) {
        hits.push({
          memory: cloneRecord(rec),
          matchedKeywords,
          exactMatches,
          prefixMatches,
        });
      }

      if (hits.length >= limit) break;
    }

    return hits;
  }

  queryByFTS(options: MemoryFTSQueryOptions): MemoryFTSQueryHit[] {
    const { scope, tags, query } = options;
    if (!tags.length || !query.trim()) return [];

    const terms = extractQueryKeywords(query, { minLength: 2, maxLength: 32, maxCount: 20 });
    if (terms.length === 0) return [];

    const tagSet = new Set(tags);
    const limit = options.limit ?? 80;
    const now = options.now ?? Date.now();
    const cutoff = options.lookbackDays !== undefined
      ? now - options.lookbackDays * 86400_000
      : undefined;

    const scored: MemoryFTSQueryHit[] = [];

    for (const rec of this.records.values()) {
      if (rec.scope !== scope || rec.status !== "active") continue;
      if (rec.expiresAt !== undefined && rec.expiresAt <= now) continue;
      if (cutoff !== undefined && rec.createdAt < cutoff) continue;
      if (!rec.tags.some((t) => tagSet.has(t))) continue;

      const haystack = `${rec.summary} ${rec.keywords.join(" ")}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        let idx = haystack.indexOf(t);
        while (idx !== -1) {
          score += 1 + Math.min(t.length, 8) * 0.1;
          idx = haystack.indexOf(t, idx + t.length);
        }
      }

      if (score > 0) {
        scored.push({
          memory: cloneRecord(rec),
          bm25Score: score,
        });
      }
    }

    scored.sort((a, b) => {
      if (b.bm25Score !== a.bm25Score) return b.bm25Score - a.bm25Score;
      return b.memory.createdAt - a.memory.createdAt;
    });

    return scored.slice(0, limit);
  }

  getKeywordDocumentFrequencies(
    scope: string,
    tags: string[],
    keywords: string[]
  ): KeywordDocFrequencyResult {
    const frequencies = new Map<string, number>();
    if (!tags.length) {
      return { totalActiveMemories: 0, frequencies };
    }
    const tagSet = new Set(tags);
    const kwSet = new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean));
    let totalActiveMemories = 0;

    for (const rec of this.records.values()) {
      if (rec.scope !== scope || rec.status !== "active") continue;
      if (!rec.tags.some((t) => tagSet.has(t))) continue;
      totalActiveMemories++;
      for (const kw of rec.keywords) {
        if (kwSet.has(kw)) {
          frequencies.set(kw, (frequencies.get(kw) ?? 0) + 1);
        }
      }
    }

    return { totalActiveMemories, frequencies };
  }

  list(filter: MemoryListFilter = {}): MemoryRecord[] {
    const tagSet = filter.tags && filter.tags.length > 0 ? new Set(filter.tags) : null;
    const statusSet = filter.status
      ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
      : null;
    const kindSet = filter.kind
      ? new Set(Array.isArray(filter.kind) ? filter.kind : [filter.kind])
      : null;

    let results = Array.from(this.records.values()).filter((rec) => {
      if (filter.scope && rec.scope !== filter.scope) return false;
      if (tagSet && !rec.tags.some((t) => tagSet.has(t))) return false;
      if (statusSet && !statusSet.has(rec.status)) return false;
      if (kindSet && !kindSet.has(rec.kind)) return false;
      if (filter.pinned !== undefined && rec.pinned !== filter.pinned) return false;
      if (filter.since !== undefined && rec.createdAt < filter.since) return false;
      if (filter.until !== undefined && rec.createdAt > filter.until) return false;
      return true;
    });

    results.sort((a, b) => b.createdAt - a.createdAt);

    if (filter.offset !== undefined && filter.offset > 0) {
      results = results.slice(filter.offset);
    }
    if (filter.limit !== undefined && filter.limit >= 0) {
      results = results.slice(0, filter.limit);
    }

    return results.map(cloneRecord);
  }

  listTags(scope?: string): MemoryTagSummary[] {
    const map = new Map<string, MemoryTagSummary>();

    for (const rec of this.records.values()) {
      if (rec.status === "deleted") continue;
      if (scope && rec.scope !== scope) continue;
      for (const tag of rec.tags) {
        const key = `${rec.scope}\0${tag}`;
        let entry = map.get(key);
        if (!entry) {
          entry = {
            scope: rec.scope,
            tag,
            count: 0,
            activeCount: 0,
            pinnedCount: 0,
            lastUpdatedAt: 0,
          };
          map.set(key, entry);
        }
        entry.count++;
        if (rec.status === "active") {
          entry.activeCount++;
          if (rec.pinned) entry.pinnedCount++;
        }
        if (rec.updatedAt > entry.lastUpdatedAt) {
          entry.lastUpdatedAt = rec.updatedAt;
        }
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
      return a.tag.localeCompare(b.tag);
    });
  }

  getStats(scope?: string, tag?: string): MemoryStats {
    let totalMemories = 0;
    let activeMemories = 0;
    let supersededMemories = 0;
    let archivedMemories = 0;
    let deletedMemories = 0;
    let pinnedMemories = 0;
    let totalTokens = 0;

    for (const rec of this.records.values()) {
      if (scope && rec.scope !== scope) continue;
      if (tag && !rec.tags.includes(tag)) continue;
      totalMemories++;
      switch (rec.status) {
        case "active":
          activeMemories++;
          if (rec.pinned) pinnedMemories++;
          totalTokens += rec.tokens;
          break;
        case "superseded":
          supersededMemories++;
          break;
        case "archived":
          archivedMemories++;
          break;
        case "deleted":
          deletedMemories++;
          break;
      }
    }

    return {
      totalMemories,
      activeMemories,
      supersededMemories,
      archivedMemories,
      deletedMemories,
      pinnedMemories,
      tagCount: tag ? (totalMemories > 0 ? 1 : 0) : this.listTags(scope).length,
      totalTokens,
    };
  }

  recordHits(ids: string[], now: number = Date.now()): void {
    for (const id of ids) {
      const rec = this.records.get(id);
      if (rec) {
        rec.hitCount++;
        rec.lastAccessedAt = now;
      }
    }
  }

  renameTag(scope: string, oldTag: string, newTag: string): number {
    if (oldTag === newTag) return 0;
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.scope !== scope) continue;
      if (!rec.tags.includes(oldTag)) continue;
      rec.tags = Array.from(new Set(rec.tags.map((t) => (t === oldTag ? newTag : t)))).sort();
      count++;
    }
    return count;
  }

  mergeTags(scope: string, sourceTags: string[], targetTag: string): number {
    const srcSet = new Set(sourceTags.filter((t) => t && t !== targetTag));
    if (srcSet.size === 0) return 0;
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.scope !== scope) continue;
      if (!rec.tags.some((t) => srcSet.has(t))) continue;
      const next = rec.tags.filter((t) => !srcSet.has(t));
      next.push(targetTag);
      rec.tags = Array.from(new Set(next)).sort();
      count++;
    }
    return count;
  }

  clearTag(scope: string, tag: string, hardDelete: boolean = false): number {
    let affected = 0;
    for (const [id, rec] of Array.from(this.records.entries())) {
      if (rec.scope !== scope || !rec.tags.includes(tag)) continue;
      if (rec.tags.length > 1) {
        rec.tags = rec.tags.filter((t) => t !== tag);
        affected++;
      } else if (hardDelete) {
        this.records.delete(id);
        affected++;
      } else {
        rec.status = "deleted";
        rec.updatedAt = Date.now();
        affected++;
      }
    }
    return affected;
  }

  pruneTag(scope: string, tag: string, maxEntries: number): MemoryPruneResult {
    const safeMax = Math.max(0, maxEntries);
    const activeInTag = Array.from(this.records.values()).filter(
      (r) => r.scope === scope && r.status === "active" && r.tags.includes(tag)
    );
    const excess = activeInTag.length - safeMax;
    if (excess <= 0) return { archivedIds: [] };

    const candidates = activeInTag
      .filter((r) => !r.pinned)
      .sort((a, b) => {
        if (a.importance !== b.importance) return a.importance - b.importance;
        if (a.hitCount !== b.hitCount) return a.hitCount - b.hitCount;
        const aTime = a.lastAccessedAt ?? a.updatedAt ?? a.createdAt;
        const bTime = b.lastAccessedAt ?? b.updatedAt ?? b.createdAt;
        return aTime - bTime;
      })
      .slice(0, excess);

    const archivedIds: string[] = [];
    const now = Date.now();
    for (const rec of candidates) {
      rec.status = "archived";
      rec.updatedAt = now;
      this.logEvent(rec.id, scope, "prune", `Auto-pruned tag "${tag}" exceeding maxEntries=${safeMax}`);
      archivedIds.push(rec.id);
    }

    return { archivedIds };
  }

  logEvent(memoryId: string, scope: string, action: MemoryEventAction, detail?: string): void {
    const list = this.events.get(memoryId) ?? [];
    list.push({
      id: this.nextEventId++,
      memoryId,
      scope,
      action,
      detail,
      createdAt: Date.now(),
    });
    this.events.set(memoryId, list);
  }

  getEvents(memoryId: string): MemoryEvent[] {
    const list = this.events.get(memoryId) ?? [];
    return [...list].sort((a, b) => {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return (b.id ?? 0) - (a.id ?? 0);
    });
  }

  rebuildFTS(): void {
    // No-op for in-memory store
  }

  close(): void {
    // No-op
  }
}
