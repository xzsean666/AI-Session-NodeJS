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

/**
 * Asynchronous counterpart of `IKnowledgeStore` for remote/edge databases
 * (Cloudflare D1, PostgreSQL, HTTP-backed stores) that cannot execute synchronously.
 * Preserves the exact same dual-pool physical isolation and explicit whitelist invariants.
 */
export interface IAsyncKnowledgeStore {
  init(): Promise<void>;
  close(): Promise<void> | void;

  // Application KB Pool (`kb`)
  upsertKbSource(input: KbSourceWriteInput): Promise<void>;
  getKbSource(kbId: string): Promise<KbSourceInfo | null>;
  listKbSources(kbIds?: string[]): Promise<KbSourceInfo[]>;
  deleteKb(kbId: string): Promise<boolean>;

  upsertKbDocument(input: KbDocumentWriteInput): Promise<void>;
  getKbDocument(kbId: string, docId: string): Promise<KnowledgeDocumentRecord | null>;
  listKbDocuments(kbId: string): Promise<KnowledgeDocumentRecord[]>;
  deleteKbDocument(kbId: string, docId: string): Promise<boolean>;

  searchKbChunks(options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): Promise<ScoredKnowledgeChunk[]>;

  getKbChunks(kbIds: string[], limit: number): Promise<ScoredKnowledgeChunk[]>;
  getKbOutline(
    kbIds: string[],
    limit?: number
  ): Promise<Array<{ sourceId: string; docId: string; heading: string }>>;

  // Multi-Tenant Scoped Tag Pool (`tag`)
  upsertTagSource(input: TagSourceWriteInput): Promise<void>;
  getTagSource(scope: string, tag: string): Promise<TagSourceInfo | null>;
  listTagSources(tags: ScopedTagRef[]): Promise<TagSourceInfo[]>;
  deleteTagSource(scope: string, tag: string): Promise<boolean>;

  upsertTagDocument(input: TagDocumentWriteInput): Promise<void>;
  getTagDocument(scope: string, docId: string): Promise<KnowledgeDocumentRecord | null>;
  listTagDocuments(tags: ScopedTagRef[]): Promise<KnowledgeDocumentRecord[]>;
  deleteTagDocument(scope: string, docId: string, tags?: string[]): Promise<boolean>;

  searchTagChunks(options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): Promise<ScoredKnowledgeChunk[]>;

  getTagChunks(tags: ScopedTagRef[], limit: number): Promise<ScoredKnowledgeChunk[]>;
  getTagOutline(
    tags: ScopedTagRef[],
    limit?: number
  ): Promise<Array<{ sourceId: string; docId: string; heading: string }>>;

  getStats(): Promise<KnowledgeStats>;
}
