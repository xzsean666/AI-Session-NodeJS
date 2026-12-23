import type {
  KbDocumentWriteInput,
  KbSourceInfo,
  KbSourceWriteInput,
  KnowledgeDocumentRecord,
  KnowledgeStats,
  ScopedTagRef,
  ScoredKnowledgeChunk,
  TagDocumentWriteInput,
  TagSourceInfo,
  TagSourceWriteInput,
} from "../types/knowledge.js";

/**
 * Runtime-agnostic storage contract for the dual-pool knowledge subsystem.
 *
 * Implementations MUST keep the two pools physically and logically isolated:
 * - Application KB pool (`kb`): keyed by `kbId`
 * - Multi-tenant Tag KB pool (`tag`): keyed by `(scope, tag)`
 *
 * Every read/search operation requires an explicit whitelist (`kbIds` or `tags`).
 * Unscoped full-table scans are intentionally absent from this interface.
 */
export interface IKnowledgeStore {
  init(): Promise<void> | void;
  close(): Promise<void> | void;

  // =========================================================================
  // Application KB Pool (`kb`) — isolated from `tag` pool
  // =========================================================================

  upsertKbSource(input: KbSourceWriteInput): void;
  getKbSource(kbId: string): KbSourceInfo | null;
  listKbSources(kbIds?: string[]): KbSourceInfo[];
  deleteKb(kbId: string): boolean;

  upsertKbDocument(input: KbDocumentWriteInput): void;
  getKbDocument(kbId: string, docId: string): KnowledgeDocumentRecord | null;
  listKbDocuments(kbId: string): KnowledgeDocumentRecord[];
  deleteKbDocument(kbId: string, docId: string): boolean;

  searchKbChunks(options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[];

  getKbChunks(kbIds: string[], limit: number): ScoredKnowledgeChunk[];
  getKbOutline(
    kbIds: string[],
    limit?: number
  ): Array<{ sourceId: string; docId: string; heading: string }>;

  // =========================================================================
  // Multi-Tenant Scoped Tag Pool (`tag`) — isolated from `kb` pool
  // =========================================================================

  upsertTagSource(input: TagSourceWriteInput): void;
  getTagSource(scope: string, tag: string): TagSourceInfo | null;
  listTagSources(tags: ScopedTagRef[]): TagSourceInfo[];
  deleteTagSource(scope: string, tag: string): boolean;

  upsertTagDocument(input: TagDocumentWriteInput): void;
  getTagDocument(scope: string, docId: string): KnowledgeDocumentRecord | null;
  listTagDocuments(tags: ScopedTagRef[]): KnowledgeDocumentRecord[];
  deleteTagDocument(scope: string, docId: string, tags?: string[]): boolean;

  searchTagChunks(options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[];

  getTagChunks(tags: ScopedTagRef[], limit: number): ScoredKnowledgeChunk[];
  getTagOutline(
    tags: ScopedTagRef[],
    limit?: number
  ): Array<{ sourceId: string; docId: string; heading: string }>;

  // =========================================================================
  // Diagnostics
  // =========================================================================

  getStats(): KnowledgeStats;
}
