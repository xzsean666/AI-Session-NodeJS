import type { TokenEstimatorFn } from "../context/token-estimator.js";
import type { IKnowledgeStore } from "../storage/knowledge-store-interface.js";
import type { ScoredMemory } from "./memory.js";

/**
 * Physical isolation pool discriminator.
 * - `kb`: Application-level named knowledge bases (`ai_kb_*`), isolated by `kbId`.
 * - `tag`: Multi-tenant scoped-tag knowledge bases (`ai_tag_kb_*`), isolated by `(scope, tag)`.
 */
export type KnowledgePool = "kb" | "tag";

/**
 * Indexing/injection mode for a knowledge source.
 * - `rag`: Header-chunked retrieval matching the query (default).
 * - `skeleton`: Extracts TypeScript/JavaScript signatures and types.
 * - `full`: Injects all indexed chunks up to token budget.
 */
export type KnowledgeMode = "rag" | "skeleton" | "full";

/**
 * Default limits for the unified knowledge service.
 */
export const DEFAULT_KNOWLEDGE_DEFAULTS = {
  mode: "rag" as KnowledgeMode,
  limit: 15,
  maxTokens: undefined as number | undefined,
  maxSectionTokens: 800,
  overlapTokens: 60,
  fallbackOnNoMatch: false,
  includeTOC: true,
  allowSharedWrite: false,
  maxTagsPerSession: 20,
  watchDebounceMs: 300,
} as const;

/**
 * Optional custom vector search callback for hybrid lexical + semantic RRF fusion.
 */
export type KnowledgeVectorSearchFn = (
  query: string,
  limit: number,
  filter: {
    pool: KnowledgePool;
    kbs?: string[];
    scopes?: Array<{ scope: string; tag: string }>;
  }
) => Promise<KnowledgeChunkRecord[]> | KnowledgeChunkRecord[];

/**
 * Raw chunk payload stored for a document.
 */
export interface KnowledgeChunkInput {
  heading: string;
  content: string;
  tokens: number;
}

/**
 * Persisted knowledge chunk record returned by stores.
 */
export interface KnowledgeChunkRecord {
  id?: number | string;
  pool: KnowledgePool;
  /**
   * Canonical source identifier:
   * - For `kb`: the registered `kbId`
   * - For `tag`: canonical `<scope>:<tag>` string(s) (first matched tag when multi-tagged)
   */
  sourceId: string;
  /** Tenant scope identifier (present for `tag` pool records, e.g. `user:u1`, `org:acme`, `shared`). */
  scope?: string;
  /** Normalized canonical tags attached to this chunk (present for `tag` pool records). */
  tags?: string[];
  /** Relative file path or caller-supplied document identifier. */
  docId: string;
  heading: string;
  content: string;
  tokens: number;
}

/**
 * Retrieved chunk annotated with relevance score and matching strategy.
 */
export interface ScoredKnowledgeChunk extends KnowledgeChunkRecord {
  score: number;
  matchedBy: Array<"fts" | "keyword" | "vector" | "direct">;
}

/**
 * Metadata summary for an application-level named KB source (`kb` pool).
 */
export interface KbSourceInfo {
  pool: "kb";
  id: string;
  title?: string;
  description?: string;
  mode: KnowledgeMode;
  sourcePath?: string;
  docCount: number;
  chunkCount: number;
  updatedAt: number;
}

/**
 * Metadata summary for a scoped-tag KB source (`tag` pool).
 */
export interface TagSourceInfo {
  pool: "tag";
  scope: string;
  tag: string;
  /** Canonical explicit tag string (e.g. `user:u1:notes`, `shared:faq`, `org:acme:sop`). */
  canonicalTag: string;
  title?: string;
  description?: string;
  mode: KnowledgeMode;
  sourcePath?: string;
  docCount: number;
  chunkCount: number;
  updatedAt: number;
}

export type KnowledgeSourceInfo = KbSourceInfo | TagSourceInfo;

/**
 * Persisted document record returned by listing APIs.
 */
export interface KnowledgeDocumentRecord {
  pool: KnowledgePool;
  sourceId: string;
  scope?: string;
  tags?: string[];
  docId: string;
  title?: string;
  contentHash: string;
  mtime?: number;
  size?: number;
  tokens: number;
  metadata?: Record<string, unknown>;
  updatedAt: number;
}

/**
 * Internal document write payload for `IKnowledgeStore.upsertKbDocument`.
 */
export interface KbDocumentWriteInput {
  kbId: string;
  docId: string;
  title?: string;
  contentHash: string;
  mtime?: number;
  size?: number;
  tokens: number;
  metadata?: Record<string, unknown>;
  chunks: KnowledgeChunkInput[];
  updatedAt?: number;
}

/**
 * Internal source upsert payload for `IKnowledgeStore.upsertKbSource`.
 */
export interface KbSourceWriteInput {
  id: string;
  title?: string;
  description?: string;
  mode: KnowledgeMode;
  sourcePath?: string;
  updatedAt?: number;
}

/**
 * Internal document write payload for `IKnowledgeStore.upsertTagDocument`.
 */
export interface TagDocumentWriteInput {
  scope: string;
  tags: string[];
  docId: string;
  title?: string;
  contentHash: string;
  mtime?: number;
  size?: number;
  tokens: number;
  metadata?: Record<string, unknown>;
  chunks: KnowledgeChunkInput[];
  updatedAt?: number;
}

/**
 * Internal source upsert payload for `IKnowledgeStore.upsertTagSource`.
 */
export interface TagSourceWriteInput {
  scope: string;
  tag: string;
  title?: string;
  description?: string;
  mode: KnowledgeMode;
  sourcePath?: string;
  updatedAt?: number;
}

/**
 * Scoped `(scope, tag)` pair used in strict tenant-filtered queries.
 */
export interface ScopedTagRef {
  scope: string;
  tag: string;
}

/**
 * Options for registering or syncing an application-level named KB (`client.knowledge.kb.register`).
 */
export interface KbRegisterInput {
  /** Unique identifier for this application knowledge base (e.g. `"product"`, `"api"`). */
  id: string;
  /** Human-readable display title. */
  title?: string;
  /** Description surfaced to routing tools so callers/models know when to query this KB. */
  description?: string;
  /** Indexing/injection mode. Defaults to `"rag"`. */
  mode?: KnowledgeMode;
  /** Filesystem path (file or directory). Requires the Node.js `ai-session` runtime adapter. */
  path?: string;
  /** Direct markdown or text string content. */
  content?: string;
  /** Virtual file map or array of `{ path, content }`. */
  files?: Record<string, string> | Array<{ path?: string; content: string }>;
  /** Supported file extensions for directory scanning. */
  extensions?: string[];
  /** Substrings/patterns to ignore during directory scanning. */
  ignore?: string[];
  /** Force full reindex even if mtime/size are unchanged. Defaults to false. */
  forceReindex?: boolean;
  /** Watch directory/file for live changes (Node.js only). */
  watch?: boolean;
  /** Debounce delay for watcher re-sync in milliseconds. Defaults to 300ms. */
  watchDebounceMs?: number;
  /** Max tokens per Markdown section chunk. Defaults to 800. */
  maxSectionTokens?: number;
  /** Token overlap between sub-chunks. Defaults to 60. */
  overlapTokens?: number;
  /** Custom token estimator. */
  tokenEstimator?: TokenEstimatorFn;
}

/**
 * Options for upserting a single document into an application-level named KB.
 */
export interface KbUpsertDocumentInput {
  kbId: string;
  docId: string;
  title?: string;
  content: string;
  mode?: KnowledgeMode;
  metadata?: Record<string, unknown>;
  maxSectionTokens?: number;
  overlapTokens?: number;
  tokenEstimator?: TokenEstimatorFn;
}

/**
 * Options for upserting a single document into the multi-tenant scoped-tag KB pool.
 */
export interface TagUpsertDocumentInput {
  userId: string;
  /** Target tags within `userId`'s authority (bare tags resolve to `user:<userId>:<tag>`). */
  tags: string[];
  docId: string;
  title?: string;
  description?: string;
  content: string;
  mode?: KnowledgeMode;
  metadata?: Record<string, unknown>;
  /** Explicit gate required to write `shared:*`, `org:*`, `project:*`, or `team:*` tags. Defaults to `false`. */
  allowSharedWrite?: boolean;
  maxSectionTokens?: number;
  overlapTokens?: number;
  tokenEstimator?: TokenEstimatorFn;
}

/**
 * Options for syncing a filesystem directory or file into the scoped-tag KB pool (Node.js only).
 */
export interface TagSyncDirectoryInput {
  userId: string;
  tags: string[];
  path: string;
  title?: string;
  description?: string;
  mode?: KnowledgeMode;
  allowSharedWrite?: boolean;
  extensions?: string[];
  ignore?: string[];
  forceReindex?: boolean;
  watch?: boolean;
  watchDebounceMs?: number;
  maxSectionTokens?: number;
  overlapTokens?: number;
  tokenEstimator?: TokenEstimatorFn;
}

/**
 * Result returned by sync / directory registration operations.
 */
export interface KnowledgeSyncResult {
  pool: KnowledgePool;
  sourceId: string;
  totalFiles: number;
  updatedFiles: number;
  deletedFiles: number;
  isIncremental: boolean;
  totalChunks: number;
}

/**
 * Query options for `knowledge.kb.search()`.
 */
export interface KbSearchOptions {
  kbs: string[];
  query: string;
  history?: Array<{ role: string; content: unknown }>;
  limit?: number;
  fallbackOnNoMatch?: boolean;
  vectorSearch?: KnowledgeVectorSearchFn;
}

/**
 * Query options for `knowledge.tag.search()`.
 */
export interface TagSearchOptions {
  userId: string;
  readTags: string[];
  query: string;
  history?: Array<{ role: string; content: unknown }>;
  limit?: number;
  fallbackOnNoMatch?: boolean;
  vectorSearch?: KnowledgeVectorSearchFn;
}

/**
 * Unified query options across explicit `kbs` and/or `readTags`.
 */
export interface KnowledgeSearchOptions {
  kbs?: string[];
  userId?: string;
  readTags?: string[];
  query: string;
  history?: Array<{ role: string; content: unknown }>;
  limit?: number;
  fallbackOnNoMatch?: boolean;
  vectorSearch?: KnowledgeVectorSearchFn;
}

/**
 * Context-building options returning a formatted system prompt block and metadata.
 */
export interface KnowledgeBuildContextOptions extends KnowledgeSearchOptions {
  /** Optional preceding persona / system instruction. */
  prompt?: string;
  /** Optional token budget cap for injected knowledge content. */
  maxTokens?: number;
  /** Whether to include a compact outline (TOC) of authorized sources. Defaults to `true`. */
  includeTOC?: boolean;
}

/**
 * Structured output returned by `buildContext()`.
 */
export interface KnowledgeContextResult {
  systemPrompt: string;
  injectedTokens: number;
  chunks: ScoredKnowledgeChunk[];
  matchedKbs: string[];
  matchedTags: string[];
}

/**
 * Options for generating a generic, model-agnostic tool definition + handler via `createTool()`.
 */
export interface KnowledgeToolOptions {
  /** Tool function name exposed to callers. Defaults to `"query_knowledge"`. */
  name?: string;
  /** Optional custom description prefix. */
  description?: string;
  /** Authorized whitelist of application KB IDs the caller/model may query. */
  kbs?: string[];
  /** Authenticated user ID bound server-side (never accepted from tool arguments). */
  userId?: string;
  /** Authorized whitelist of scoped tags bound server-side (never expanded by tool arguments). */
  readTags?: string[];
  limit?: number;
  maxTokens?: number;
  fallbackOnNoMatch?: boolean;
  vectorSearch?: KnowledgeVectorSearchFn;
}

/**
 * Per-session knowledge configuration (`SessionOptions.knowledge`), symmetric with `SessionOptions.memory`.
 */
export interface SessionKnowledgeOptions {
  /** Application-level named KBs enabled for this session. */
  kbs?: string[];
  /** Shorthand read tags (alias for `readTags` when omitted). */
  tags?: string[];
  /** Scoped tags this session is allowed to read from the `tag` pool. */
  readTags?: string[];
  /** Max chunks to retrieve per turn. */
  limit?: number;
  /** Max token budget for injected knowledge context per turn. */
  maxTokens?: number;
  /** Optional prefix prompt for the knowledge context section. */
  prompt?: string;
  /** Whether to include source TOC headings. Defaults to `true`. */
  includeTOC?: boolean;
  fallbackOnNoMatch?: boolean;
  vectorSearch?: KnowledgeVectorSearchFn;
}

/**
 * Options for `AIClient.buildExternalContext()` to compose knowledge and memory for any external loop.
 */
export interface ExternalContextOptions {
  userId: string;
  query: string;
  history?: Array<{ role: string; content: unknown }>;
  prompt?: string;
  knowledge?: {
    kbs?: string[];
    readTags?: string[];
    tags?: string[];
    limit?: number;
    maxTokens?: number;
    includeTOC?: boolean;
    fallbackOnNoMatch?: boolean;
    vectorSearch?: KnowledgeVectorSearchFn;
  };
  memory?: {
    readTags?: string[];
    tags?: string[];
    topK?: number;
    maxTokens?: number;
    minScore?: number;
  };
}

/**
 * Result returned by `AIClient.buildExternalContext()`.
 */
export interface ExternalContextResult {
  systemPrompt: string;
  injectedTokens: number;
  knowledge?: KnowledgeContextResult;
  memory?: {
    formattedContext: string;
    memories: ScoredMemory[];
    tokens: number;
  };
}

/**
 * Aggregate diagnostics returned by `knowledge.getStats()` and `AIClient.getHealth()`.
 */
export interface KnowledgeStats {
  kb: {
    sources: number;
    docs: number;
    chunks: number;
    hasFTS5: boolean;
  };
  tag: {
    sources: number;
    docs: number;
    chunks: number;
    tags: number;
    hasFTS5: boolean;
  };
}

/**
 * Client-level knowledge service configuration (`AIClientOptions.knowledge`).
 */
export interface KnowledgeConfig {
  enabled?: boolean;
  /** Custom `IKnowledgeStore` implementation (defaults to `SQLiteKnowledgeStore` or `InMemoryKnowledgeStore`). */
  store?: IKnowledgeStore;
  /** Optional dedicated SQLite database path for hard file-level isolation. */
  knowledgeDbPath?: string;
  /** Default chunk limit per search. Defaults to `15`. */
  defaultLimit?: number;
  /** Default token cap for `buildContext()`. */
  defaultMaxTokens?: number;
  /** Default gate for writing shared/org/project/team tags. Defaults to `false`. */
  allowSharedWrite?: boolean;
  /** Maximum number of read/write tags accepted per call. Defaults to `20`. */
  maxTagsPerSession?: number;
  /** Default hybrid vector search hook. */
  vectorSearch?: KnowledgeVectorSearchFn;
  /** Custom token estimator. */
  tokenEstimator?: TokenEstimatorFn;
}
