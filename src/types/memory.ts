import type { IProvider } from "../provider/provider.js";

/**
 * Default boundary markers for inline memory extraction blocks.
 * Designed to avoid collisions with HTML, XML, JSX, and Markdown.
 */
export const DEFAULT_MEMORY_START_TAG = "<<<AI_MEMORY>>>";
export const DEFAULT_MEMORY_END_TAG = "<<<END_AI_MEMORY>>>";

/**
 * Default Ebbinghaus half-life (in days) per memory kind.
 */
export const DEFAULT_MEMORY_HALF_LIFE_DAYS = {
  episode: 14,
  fact: 30,
  decision: 60,
  preference: 180,
  rule: 180,
  pinned: Number.POSITIVE_INFINITY,
} as const;

/**
 * Production defaults aligned with LOCOMO / LongMemEval / Mem0 / Supermemory benchmarks.
 */
export const DEFAULT_MEMORY_DEFAULTS = {
  extractMode: "async" as MemoryExtractMode,
  injectionPosition: "ephemeral-context" as MemoryInjectionPosition,
  topK: 5,
  maxTopK: 10,
  maxMemoryTokens: 1200,
  maxCandidates: 80,
  minScore: 0.25,
  rrfK: 60,
  recencyFloor: 0.3,
  maxEntriesPerTag: 1000,
  maxSummaryLength: 800,
  maxKeywordsPerMemory: 16,
  minKeywordLength: 2,
  maxKeywordLength: 32,
  minUserMessageLength: 4,
  minImportanceToStore: 0.2,
  allowSharedWrite: false,
  maxTagsPerSession: 20,
  injectionPolicy: "reject" as MemoryInjectionPolicy,
  dedupJaccardThreshold: 0.8,
  idfCommonRatioThreshold: 0.4,
  idfPenaltyMultiplier: 0.35,
  enableConflictResolution: false,
  defaultMatchMode: "any" as MemoryMatchMode,
} as const;

/**
 * Semantic category of a memory record.
 */
export type MemoryKind = "fact" | "preference" | "decision" | "rule" | "episode";

/**
 * Lifecycle state of a memory record.
 */
export type MemoryStatus = "active" | "superseded" | "archived" | "deleted";

/**
 * Supported namespace scope types for multi-tenant isolation and sharing.
 */
export type MemoryScopeType = "user" | "shared" | "org" | "project" | "team";

/**
 * Memory extraction strategy.
 * - `async`: Dedicated out-of-band JSON extraction call (default — auto-reuses client `provider` when `extractProvider` is omitted; keeps main reply clean, fast, and cache-friendly).
 * - `inline`: Single LLM call with hidden boundary markers stripped before delivery (opt-in for strong models to save one background call).
 */
export type MemoryExtractMode = "inline" | "async";

/**
 * Language policy for extracted persistent memories.
 * - `auto` / `match` (default): Keep `summary` in the user's language and emit bilingual `keywords`
 *   (source key terms + canonical English keywords + verbatim IDs/proper nouns) for cross-lingual recall.
 * - `en`: Store `summary` and canonical `keywords` in English while preserving exact proper nouns/IDs.
 */
export type MemoryExtractLanguage = "auto" | "match" | "en";

/**
 * Optional query transformer (e.g., expanding non-English queries with English pivot keywords)
 * invoked fail-open before memory retrieval.
 */
export type MemoryQueryTransformFn = (
  query: string,
  context: {
    readTags: string[];
    previousUserText?: string;
  }
) => Promise<string> | string;

/**
 * Strategy for injecting retrieved memories into provider requests.
 * - `ephemeral-context`: Attached before the last user message in request view only; never persisted (KV-cache friendly, default).
 * - `system-tail`: Appended after static system prompt and knowledge context.
 */
export type MemoryInjectionPosition = "ephemeral-context" | "system-tail";

/**
 * Keyword matching mode for inverted-index candidate lookup.
 */
export type MemoryMatchMode = "any" | "all";

/**
 * Policy applied when a potential prompt-injection payload is detected during extraction.
 */
export type MemoryInjectionPolicy = "reject" | "warn";

/**
 * Event actions recorded in the memory audit trail (`ai_memory_events`).
 */
export type MemoryEventAction =
  | "add"
  | "merge"
  | "supersede"
  | "prune"
  | "archive"
  | "delete"
  | "consolidate";

/**
 * Parsed scoped tag descriptor produced by `parseScopedTag()`.
 */
export interface ParsedScopedTag {
  /** Original raw tag string passed by caller. */
  raw: string;
  /** Canonical scope identifier (e.g. `user:u1`, `shared`, `project:crm`). */
  scope: string;
  /** Namespace type prefix. */
  scopeType: MemoryScopeType;
  /** Optional entity identifier (present for `user`, `org`, `project`, `team`). */
  scopeId?: string;
  /** Normalized tag name within the scope. */
  tag: string;
  /** True when the scope is shared across multiple users (`shared`, `org`, `project`, `team`). */
  isShared: boolean;
}

/**
 * Resolved read and write tag permissions for a session.
 */
export interface ResolvedSessionTags {
  readTags: ParsedScopedTag[];
  writeTags: ParsedScopedTag[];
}

/**
 * Persisted persistent-memory record.
 */
export interface MemoryRecord {
  id: string;
  scope: string;
  tags: string[];
  summary: string;
  kind: MemoryKind;
  importance: number;
  pinned: boolean;
  status: MemoryStatus;
  supersedesId?: string;
  contentHash: string;
  tokens: number;
  sourceUserId?: string;
  sourceSessionId?: string;
  sourceMsgId?: string;
  keywords: string[];
  metadata?: Record<string, unknown>;
  hitCount: number;
  lastAccessedAt?: number;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Input payload for saving a new memory record into storage.
 */
export interface MemoryRecordInput {
  id?: string;
  scope: string;
  tags: string[];
  summary: string;
  kind?: MemoryKind;
  importance?: number;
  pinned?: boolean;
  status?: MemoryStatus;
  supersedesId?: string;
  contentHash: string;
  tokens: number;
  sourceUserId?: string;
  sourceSessionId?: string;
  sourceMsgId?: string;
  keywords: string[];
  metadata?: Record<string, unknown>;
  expiresAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Partial update patch for an existing memory record.
 */
export interface MemoryRecordPatch {
  summary?: string;
  kind?: MemoryKind;
  importance?: number;
  pinned?: boolean;
  status?: MemoryStatus;
  supersedesId?: string;
  contentHash?: string;
  tokens?: number;
  keywords?: string[];
  tags?: string[];
  metadata?: Record<string, unknown>;
  expiresAt?: number;
  updatedAt?: number;
}

/**
 * Audit trail event entry.
 */
export interface MemoryEvent {
  id?: number;
  memoryId: string;
  scope: string;
  action: MemoryEventAction;
  detail?: string;
  createdAt: number;
}

/**
 * Parsed JSON payload emitted by the LLM inside memory boundary markers.
 */
export interface MemoryExtractPayload {
  skip?: boolean;
  summary?: string;
  keywords?: string[];
  kind?: MemoryKind;
  importance?: number;
  supersedesHint?: string;
}

/**
 * Validated candidate ready to be ingested by `MemoryManager`.
 */
export interface MemoryCandidate {
  summary: string;
  keywords: string[];
  kind: MemoryKind;
  importance: number;
  supersedesHint?: string;
  pinned?: boolean;
  tags?: ParsedScopedTag[];
  sourceUserId?: string;
  sourceSessionId?: string;
  sourceMsgId?: string;
  metadata?: Record<string, unknown>;
  expiresAt?: number;
}

/**
 * Retrieved memory annotated with scoring breakdown.
 */
export interface ScoredMemory {
  memory: MemoryRecord;
  score: number;
  rrfScore: number;
  decayFactor: number;
  importanceBoost: number;
  matchedBy: Array<"keyword" | "fts" | "vector">;
}

/**
 * Keyword document-frequency statistics for IDF downweighting.
 */
export interface KeywordDocFrequencyResult {
  totalActiveMemories: number;
  frequencies: Map<string, number>;
}

/**
 * Tag listing summary entry.
 */
export interface MemoryTagSummary {
  scope: string;
  tag: string;
  count: number;
  activeCount: number;
  pinnedCount: number;
  lastUpdatedAt: number;
}

/**
 * Aggregate statistics returned by `getStats()`.
 */
export interface MemoryStats {
  totalMemories: number;
  activeMemories: number;
  supersededMemories: number;
  archivedMemories: number;
  deletedMemories: number;
  pinnedMemories: number;
  tagCount: number;
  totalTokens: number;
}

/**
 * Query filter for listing memories.
 */
export interface MemoryListFilter {
  scope?: string;
  tags?: string[];
  status?: MemoryStatus | MemoryStatus[];
  kind?: MemoryKind | MemoryKind[];
  pinned?: boolean;
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

/**
 * Optional plugin callback for external vector search (e.g. sqlite-vec, Cloudflare Vectorize, pgvector).
 */
export type MemoryVectorSearchFn = (
  query: string,
  limit: number,
  scope: string,
  tags: string[]
) => Promise<Array<{ memoryId: string; score: number }>>;

/**
 * Optional plugin callback for embedding generation (reserved for Phase 3).
 */
export type MemoryEmbedderFn = (text: string) => Promise<number[]>;

/**
 * Optional plugin callback for final candidate reranking (e.g. cross-encoder).
 */
export type MemoryRerankerFn = (
  query: string,
  candidates: ScoredMemory[]
) => Promise<ScoredMemory[]>;

/**
 * Custom boundary tag configuration.
 */
export interface MemoryBoundaryTags {
  startTag?: string;
  endTag?: string;
  /** Optional nonce suffix appended to boundary tags to prevent spoofing. */
  nonce?: string;
}

/**
 * Retrieval tuning parameters.
 */
export interface MemoryRetrievalOptions {
  /** Desired number of injected memories (default: 5). */
  topK?: number;
  /** Hard upper bound on injected memories regardless of topK (default: 10). */
  maxTopK?: number;
  /** Maximum total token budget for injected memory context (default: 1200). */
  maxMemoryTokens?: number;
  /** Candidate pool size per retrieval channel (default: 80). */
  maxCandidates?: number;
  /** Minimum final score threshold to inject a memory (default: 0.25). */
  minScore?: number;
  /** Reciprocal Rank Fusion constant k (default: 60). */
  rrfK?: number;
  /** Minimum Ebbinghaus decay floor (default: 0.3). */
  recencyFloor?: number;
  /** Optional override for per-kind half-life days. */
  halfLifeDays?: Partial<Record<MemoryKind, number>>;
  /** Keyword match mode for inverted index lookup (default: 'any'). */
  matchMode?: MemoryMatchMode;
  /** Optional lookback window in days. */
  lookbackDays?: number;
  /** Ratio threshold (0-1) above which a keyword is treated as common noise and penalized (default: 0.4). */
  idfCommonRatioThreshold?: number;
  /** Multiplier applied to common keywords exceeding `idfCommonRatioThreshold` (default: 0.35). */
  idfPenaltyMultiplier?: number;
  /** Optional semantic vector search plugin slot. */
  vectorSearch?: MemoryVectorSearchFn;
  /** Optional embedding generator plugin slot. */
  embedder?: MemoryEmbedderFn;
  /** Optional reranker plugin slot. */
  reranker?: MemoryRerankerFn;
  /** Optional query rewriter/expander invoked fail-open before retrieval (e.g., cross-lingual keywords). */
  transformQuery?: MemoryQueryTransformFn;
  /**
   * Optional list of durable memory kinds (e.g. `["preference", "rule"]`) to surface on
   * non-greeting turns even when lexical overlap with the current query is low or zero.
   * Disabled (`undefined`) by default.
   */
  alwaysIncludeKinds?: MemoryKind[];
  /**
   * Maximum number of memories added via `alwaysIncludeKinds` per retrieval (default: 2).
   * Still strictly bounded by `maxMemoryTokens`.
   */
  alwaysIncludeLimit?: number;
}

/**
 * Retention, deduplication, and maintenance parameters.
 */
export interface MemoryRetentionOptions {
  /** Maximum active memories retained per `(scope, tag)` before pruning (default: 1000). */
  maxEntriesPerTag?: number;
  /** Jaccard keyword similarity threshold for L1 deduplication/merge (default: 0.8). */
  dedupJaccardThreshold?: number;
  /** Enable L2 conflict resolution (`supersedesHint` marks older memories as superseded). Default: false. */
  enableConflictResolution?: boolean;
  /** Optional directory path for debounced one-way Markdown mirror exports. Disabled by default. */
  mirrorDir?: string;
}

/**
 * Security & OWASP ASI06 write-path validation parameters.
 */
export interface MemorySecurityOptions {
  /** Allow writing to shared scopes (`shared:`, `org:`, `project:`, `team:`). Default: false. */
  allowSharedWrite?: boolean;
  /** Maximum allowed characters in extracted `summary` (default: 800). */
  maxSummaryLength?: number;
  /** Maximum keywords retained per memory (default: 12). */
  maxKeywordsPerMemory?: number;
  /** Minimum keyword length (default: 2). */
  minKeywordLength?: number;
  /** Maximum keyword length (default: 32). */
  maxKeywordLength?: number;
  /** Minimum user message length required to trigger extraction (default: 4). */
  minUserMessageLength?: number;
  /** Minimum importance threshold (0-1) required to persist an extracted memory (default: 0.2). */
  minImportanceToStore?: number;
  /** Action taken when prompt injection heuristics trigger (default: 'reject'). */
  injectionPolicy?: MemoryInjectionPolicy;
  /** Maximum number of tags allowed per session (default: 20). */
  maxTagsPerSession?: number;
}

/**
 * Lifecycle observability hooks (all invoked fail-open inside try/catch).
 */
export interface MemoryHooks {
  onMemoryRetrieved?: (info: {
    userId?: string;
    sessionId?: string;
    query: string;
    memories: ScoredMemory[];
    durationMs: number;
  }) => void;
  onMemoryExtracted?: (info: {
    userId?: string;
    sessionId?: string;
    mode: MemoryExtractMode;
    candidate?: MemoryCandidate;
    skipped: boolean;
    reason?: string;
  }) => void;
  onMemoryError?: (info: {
    stage: "extract" | "filter" | "validate" | "retrieve" | "ingest" | "storage" | "mirror" | "hook";
    error: unknown;
    detail?: string;
  }) => void;
}

/**
 * Global memory configuration attached to `AIClientOptions.memory`.
 */
export interface MemoryConfig {
  enabled?: boolean;
  /** Optional standalone SQLite path for memories. When omitted, shares `SQLiteStorage` database. */
  memoryDbPath?: string;
  /** Optional SQLite FTS5 tokenizer (`"unicode61"` default, or `"trigram"` for CJK/code substring matching). */
  tokenizer?: "unicode61" | "trigram";
  /** Custom `IMemoryStorage` adapter (overrides default SQLite/InMemory storage). */
  storage?: import("../storage/memory-storage-interface.js").IMemoryStorage;
  /** Extraction mode (default: 'async'; automatically reuses client `provider` when `extractProvider` is omitted). */
  extractMode?: MemoryExtractMode;
  /** Language policy for extracted memories (default: 'auto' — summary in user language, bilingual keywords). */
  extractLanguage?: MemoryExtractLanguage;
  /** Optional dedicated provider for `async` extraction mode (defaults to `AIClient`'s provider). */
  extractProvider?: IProvider;
  /** Optional model override for `async` extraction mode. */
  extractModel?: string;
  /** Dynamic memory injection position (default: 'ephemeral-context'). */
  injectionPosition?: MemoryInjectionPosition;
  /** Custom boundary tag markers (default: <<<AI_MEMORY>>> / <<<END_AI_MEMORY>>>). */
  boundaryTags?: MemoryBoundaryTags;
  /** Extra domain-specific extraction instructions appended to the default prompt. */
  customExtractRules?: string;
  /** Fully replace the default extraction instruction prompt. */
  extractPrompt?: string;
  /** Optional custom extractor implementation overriding inline/async defaults. */
  extractor?: IMemoryExtractor;
  /** Default tags used when a session enables `memory: true`. */
  defaultTags?: string[];
  retrieval?: MemoryRetrievalOptions;
  retention?: MemoryRetentionOptions;
  security?: MemorySecurityOptions;
  hooks?: MemoryHooks;
}

/**
 * Independent, strictly read-only memory source attached to a session (or a single turn).
 * Useful for entity/domain/reference memory pools that must not compete with the user's
 * personal memory token/topK budget or mix into `<retrieved_memory_context>`.
 */
export interface SessionMemorySource {
  /** Unique identifier for upsert/removal/deduplication (e.g. `"entity:m_abc"`). */
  id: string;
  /** Optional display label rendered in the untrusted context container header. */
  label?: string;
  /** Strictly read-only scoped tags (`shared:*`, `org:<id>:*`, `project:<id>:*`, `team:<id>:*`, or own private tags). */
  readTags: string[];
  /** Independent topK limit for this source (defaults to retriever's configured `topK`). */
  topK?: number;
  /** Independent maximum token budget for this source (defaults to retriever's configured `maxMemoryTokens`). */
  maxTokens?: number;
  /** Additional per-source retrieval overrides (`alwaysIncludeKinds`, `minScore`, `halfLifeDays`, etc.). */
  retrieval?: MemoryRetrievalOptions;
  /** When `true`, persist this source in `SessionData.memoryConfig.memorySources` (default: `false`, runtime-only). */
  persist?: boolean;
}

/**
 * Per-session memory configuration attached to `SessionOptions.memory`.
 */
export interface SessionMemoryOptions {
  enabled?: boolean;
  /** Shorthand tags used for both reading and writing. */
  tags?: string[];
  /** Explicit read tag list (supports `shared:`, `org:`, `project:`, `team:`, `user:<self>:`, or bare tags). */
  readTags?: string[];
  /** Explicit write tag list (shared writes require `allowSharedWrite: true`). */
  writeTags?: string[];
  /** Independent read-only memory sources retrieved with separate budgets and container labels. */
  memorySources?: SessionMemorySource[];
  /** Override `allowSharedWrite` for this session (default: inherits global / false). */
  allowSharedWrite?: boolean;
  /** Override extraction mode for this session. */
  extractMode?: MemoryExtractMode;
  /** Override extraction language policy for this session. */
  extractLanguage?: MemoryExtractLanguage;
  /** Override injection position for this session. */
  injectionPosition?: MemoryInjectionPosition;
  /** Override boundary tag markers for this session. */
  boundaryTags?: MemoryBoundaryTags;
  /** Extra domain-specific extraction rules for this session. */
  customExtractRules?: string;
  /** Fully override extraction prompt for this session. */
  extractPrompt?: string;
  /** Per-session retrieval overrides. */
  retrieval?: MemoryRetrievalOptions;
  /** Per-session retention overrides. */
  retention?: MemoryRetentionOptions;
  /** Per-session security overrides. */
  security?: MemorySecurityOptions;
  /** Per-session hooks (composed with global hooks if both exist). */
  hooks?: MemoryHooks;
}

/**
 * Non-sensitive snapshot persisted on `SessionData` so `loadSession()` can restore session memory tags/mode.
 */
export interface SessionMemorySnapshot {
  enabled: boolean;
  tags?: string[];
  readTags?: string[];
  writeTags?: string[];
  memorySources?: SessionMemorySource[];
  extractMode?: MemoryExtractMode;
  injectionPosition?: MemoryInjectionPosition;
  allowSharedWrite?: boolean;
}

/**
 * Extraction result returned by `IMemoryExtractor.extract()`.
 */
export type MemoryExtractionResult =
  | { ok: true; skipped: true; reason?: string }
  | { ok: true; skipped: false; candidate: MemoryCandidate }
  | { ok: false; skipped: false; reason: string; raw?: string; blocked?: boolean };

/**
 * Context passed into `IMemoryExtractor.extract()`.
 */
export interface MemoryExtractContext {
  userId?: string;
  sessionId?: string;
  sourceMsgId?: string;
  userText: string;
  assistantRawText?: string;
  extractedJsonText?: string | null;
  truncated?: boolean;
  writeTags: ParsedScopedTag[];
  extractLanguage?: MemoryExtractLanguage;
  security?: MemorySecurityOptions;
  onError?: MemoryHooks["onMemoryError"];
}

/**
 * Pluggable memory extraction strategy interface (`inline` default, `async` extension slot).
 */
export interface IMemoryExtractor {
  readonly mode: MemoryExtractMode;
  /**
   * Builds the static extraction instruction appended to the system prompt tail (empty string for async mode).
   */
  buildInstruction(options?: {
    boundaryTags?: MemoryBoundaryTags;
    customExtractRules?: string;
    extractPrompt?: string;
    extractLanguage?: MemoryExtractLanguage;
  }): string;
  /**
   * Parses and validates a candidate memory from a completed conversation turn.
   * Must be Fail-Open (never throw on invalid LLM output).
   */
  extract(context: MemoryExtractContext): Promise<MemoryExtractionResult>;
}

/**
 * Options for `MemoryManager.consolidate()`.
 */
export interface MemoryConsolidateOptions {
  scope: string;
  tag: string;
  dryRun?: boolean;
  provider?: IProvider;
  maxMemoriesToInspect?: number;
}

/**
 * Result returned by `MemoryManager.consolidate()`.
 */
export interface MemoryConsolidateResult {
  scope: string;
  tag: string;
  dryRun: boolean;
  inspectedCount: number;
  mergedCount: number;
  supersededIds: string[];
  createdIds: string[];
}

/**
 * Options for `MemoryManager.export()`.
 */
export interface MemoryExportOptions {
  scope?: string;
  tags?: string[];
  format?: "markdown" | "json";
  includeInactive?: boolean;
}
