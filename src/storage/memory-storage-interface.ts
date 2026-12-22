import type {
  KeywordDocFrequencyResult,
  MemoryEvent,
  MemoryEventAction,
  MemoryListFilter,
  MemoryMatchMode,
  MemoryRecord,
  MemoryRecordInput,
  MemoryRecordPatch,
  MemoryStats,
  MemoryTagSummary,
} from "../types/memory.js";

export interface MemoryKeywordQueryOptions {
  scope: string;
  tags: string[];
  keywords: string[];
  matchMode?: MemoryMatchMode;
  lookbackDays?: number;
  limit?: number;
  now?: number;
}

export interface MemoryFTSQueryOptions {
  scope: string;
  tags: string[];
  query: string;
  lookbackDays?: number;
  limit?: number;
  now?: number;
}

export interface MemoryKeywordQueryHit {
  memory: MemoryRecord;
  matchedKeywords: string[];
  exactMatches: number;
  prefixMatches: number;
}

export interface MemoryFTSQueryHit {
  memory: MemoryRecord;
  bm25Score: number;
}

export interface MemoryPruneResult {
  archivedIds: string[];
}

/**
 * Pluggable persistence contract for persistent memories.
 * Compatible with Node.js `node:sqlite`, in-memory stores, Cloudflare D1, or PostgreSQL.
 */
export interface IMemoryStorage {
  init(): void | Promise<void>;

  save(input: MemoryRecordInput): MemoryRecord | Promise<MemoryRecord>;
  getById(id: string): MemoryRecord | null | Promise<MemoryRecord | null>;
  update(id: string, patch: MemoryRecordPatch): MemoryRecord | null | Promise<MemoryRecord | null>;
  delete(id: string, hardDelete?: boolean): boolean | Promise<boolean>;

  findByContentHash(
    scope: string,
    contentHash: string
  ): MemoryRecord | null | Promise<MemoryRecord | null>;

  findBySourceMessage(
    scope: string,
    sourceMsgId: string,
    contentHash?: string
  ): MemoryRecord | null | Promise<MemoryRecord | null>;

  queryByKeywords(
    options: MemoryKeywordQueryOptions
  ): MemoryKeywordQueryHit[] | Promise<MemoryKeywordQueryHit[]>;

  queryByFTS(
    options: MemoryFTSQueryOptions
  ): MemoryFTSQueryHit[] | Promise<MemoryFTSQueryHit[]>;

  getKeywordDocumentFrequencies(
    scope: string,
    tags: string[],
    keywords: string[]
  ): KeywordDocFrequencyResult | Promise<KeywordDocFrequencyResult>;

  list(filter?: MemoryListFilter): MemoryRecord[] | Promise<MemoryRecord[]>;
  listTags(scope?: string): MemoryTagSummary[] | Promise<MemoryTagSummary[]>;
  getStats(scope?: string, tag?: string): MemoryStats | Promise<MemoryStats>;

  recordHits(ids: string[], now?: number): void | Promise<void>;

  renameTag(
    scope: string,
    oldTag: string,
    newTag: string
  ): number | Promise<number>;

  mergeTags(
    scope: string,
    sourceTags: string[],
    targetTag: string
  ): number | Promise<number>;

  clearTag(
    scope: string,
    tag: string,
    hardDelete?: boolean
  ): number | Promise<number>;

  pruneTag(
    scope: string,
    tag: string,
    maxEntries: number
  ): MemoryPruneResult | Promise<MemoryPruneResult>;

  logEvent(
    memoryId: string,
    scope: string,
    action: MemoryEventAction,
    detail?: string
  ): void | Promise<void>;

  getEvents(memoryId: string): MemoryEvent[] | Promise<MemoryEvent[]>;

  rebuildFTS(): void | Promise<void>;

  close(): void | Promise<void>;
}
