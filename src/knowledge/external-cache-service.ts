import { defaultTokenEstimator, type TokenEstimatorFn } from "../context/token-estimator.js";
import type { IExternalCacheStore } from "../storage/external-cache-store-interface.js";
import {
  DEFAULT_EXTERNAL_CACHE_DEFAULTS,
  type ExternalCacheConfig,
  type ExternalCacheEntry,
  type ExternalCacheFreshness,
  type ExternalCacheSourceKind,
  type ExternalCacheSourceRef,
  type ExternalCacheStats,
  type ExternalCacheToolOptions,
  type ExternalCacheWriteInput,
  type ScoredExternalCacheEntry,
  type ToolKnowledgeCacheOptions,
} from "../types/external-cache.js";
import type { ToolSpec } from "../types/session.js";
import {
  parseAndVerifyWebCacheBlock,
  type VerifyWebCacheInput,
} from "./external-cache-extractor.js";
import {
  computeExternalCacheContentHash,
  computeToolCacheKey,
  formatExternalCacheContext,
  isTrivialExternalCacheQuery,
  normalizeCacheQuery,
  resolveExternalCacheTtls,
} from "./external-cache-utils.js";
import { expandKnowledgeQuery } from "./query-utils.js";

const TOOL_SOURCE_META_MARKER = Symbol.for("ai-session.toolSourceMeta");
const EXTERNAL_CACHE_TOOL_MARKER = Symbol.for("ai-session.readOnlyKnowledgeTool");

export interface ToolSourceMeta {
  kind: "tool" | "mcp";
  sourceName: string;
}

/**
 * Attaches non-enumerable origin metadata (`tool` or `mcp`) to a `ToolSpec`
 * so the external cache records accurate provenance.
 */
export function tagToolSourceMeta(spec: ToolSpec, meta: ToolSourceMeta): void {
  Object.defineProperty(spec, TOOL_SOURCE_META_MARKER, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

/**
 * Reads origin metadata previously attached to a `ToolSpec`, if any.
 */
export function getToolSourceMeta(spec: ToolSpec): ToolSourceMeta | undefined {
  return (spec as unknown as Record<symbol, ToolSourceMeta | undefined>)[TOOL_SOURCE_META_MARKER];
}

function normalizeToolCacheOptions(
  raw: boolean | ToolKnowledgeCacheOptions | undefined
): ToolKnowledgeCacheOptions | null {
  if (!raw) return null;
  if (raw === true) return { enabled: true };
  if (raw.enabled === false) return null;
  return { ...raw, enabled: true };
}

function serializedLooksLikeError(serialized: string): boolean {
  const trimmed = serialized.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { error?: unknown }).error === "string"
    ) {
      return true;
    }
  } catch {
    // non-JSON result
  }
  return false;
}

function truncateSummary(text: string, maxChars: number = 800): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

/**
 * Unified runtime-agnostic service managing the public external knowledge cache pool
 * (`client.knowledge.cache`, backed by `ai_ext_cache_*` tables).
 *
 * Supports two write paths:
 * 1. Explicit opt-in Tool / MCP invocations (`ToolSpec.knowledgeCache`).
 * 2. Verified inline `<<<AI_WEB_CACHE>>>` blocks emitted after built-in `web_search` turns.
 *
 * And two read paths:
 * 1. Exact fresh-only hit interception for Tool / MCP calls (0ms replay).
 * 2. Conservative pre-put RAG injection (`<retrieved_external_cache>`) plus optional `createTool()`.
 */
export class ExternalCacheService {
  public readonly store: IExternalCacheStore;
  public readonly config: ExternalCacheConfig;
  private readonly tokenEstimator: TokenEstimatorFn;
  private readonly maxEntries: number;
  private readonly maxResultChars: number;
  private readonly defaultLimit: number;
  private readonly defaultMaxTokens: number;
  private readonly defaultIncludeStale: boolean;

  constructor(store: IExternalCacheStore, config: ExternalCacheConfig = {}) {
    this.store = store;
    this.config = config;
    this.tokenEstimator = defaultTokenEstimator;
    this.maxEntries = config.maxEntries ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxEntries;
    this.maxResultChars = config.maxResultChars ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxResultChars;
    this.defaultLimit = config.defaultLimit ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.prePutLimit;
    this.defaultMaxTokens =
      config.defaultMaxTokens ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.prePutMaxTokens;
    this.defaultIncludeStale =
      config.includeStale ?? DEFAULT_EXTERNAL_CACHE_DEFAULTS.includeStaleInRag;
  }

  private maybePrune(now: number): void {
    try {
      this.store.prune({ now, maxEntries: this.maxEntries });
    } catch {
      // Fail-open on background maintenance
    }
  }

  /**
   * Direct upsert into the external cache store with automatic capacity enforcement.
   */
  upsert(input: ExternalCacheWriteInput): ExternalCacheEntry {
    const entry = this.store.upsert(input);
    this.maybePrune(entry.fetchedAt);
    return entry;
  }

  /**
   * Checks for a **fresh** cached result for an opt-in Tool / MCP invocation.
   * Returns `null` on miss, stale, or expired so callers re-execute and refresh stale entries.
   */
  lookupToolResult(params: {
    spec: ToolSpec;
    args: Record<string, unknown>;
    now?: number;
  }): { serialized: string; entry: ExternalCacheEntry } | null {
    const opts = normalizeToolCacheOptions(params.spec.knowledgeCache);
    if (!opts) return null;

    const ttls = resolveExternalCacheTtls({
      volatility: opts.volatility,
      ttlMs: opts.ttlMs,
      softTtlMs: opts.softTtlMs,
      ttlOverrides: this.config.ttlOverrides,
      defaultVolatility: DEFAULT_EXTERNAL_CACHE_DEFAULTS.defaultToolVolatility,
    });
    if (!ttls) return null;

    const meta = getToolSourceMeta(params.spec);
    const sourceName = meta?.sourceName ?? params.spec.name;
    const cacheKey = computeToolCacheKey(sourceName, params.args, opts.keyFn);

    const hit = this.store.getByCacheKey(cacheKey, {
      now: params.now,
      includeExpired: false,
      touch: true,
    });
    if (!hit || hit.freshness !== "fresh" || hit.entry.rawResult === undefined) {
      return null;
    }

    return {
      serialized: hit.entry.rawResult,
      entry: hit.entry,
    };
  }

  /**
   * Persists a successful opt-in Tool / MCP result into the public external cache pool.
   * Fails open (returns `null`) on errors, oversized payloads, or rejected `shouldCache` checks.
   */
  saveToolResult(params: {
    spec: ToolSpec;
    args: Record<string, unknown>;
    rawResult: unknown;
    serializedResult: string;
    now?: number;
  }): ExternalCacheEntry | null {
    const opts = normalizeToolCacheOptions(params.spec.knowledgeCache);
    if (!opts) return null;

    const ttls = resolveExternalCacheTtls({
      volatility: opts.volatility,
      ttlMs: opts.ttlMs,
      softTtlMs: opts.softTtlMs,
      ttlOverrides: this.config.ttlOverrides,
      defaultVolatility: DEFAULT_EXTERNAL_CACHE_DEFAULTS.defaultToolVolatility,
    });
    if (!ttls) return null;

    const maxChars = opts.maxResultChars ?? this.maxResultChars;
    if (params.serializedResult.length > maxChars) {
      return null;
    }

    if (opts.shouldCache) {
      try {
        if (!opts.shouldCache(params.rawResult, params.args)) {
          return null;
        }
      } catch {
        return null;
      }
    } else if (serializedLooksLikeError(params.serializedResult)) {
      return null;
    }

    const meta = getToolSourceMeta(params.spec);
    const sourceKind: ExternalCacheSourceKind = meta?.kind ?? "tool";
    const sourceName = meta?.sourceName ?? params.spec.name;
    const cacheKey = computeToolCacheKey(sourceName, params.args, opts.keyFn);

    let summary = truncateSummary(params.serializedResult);
    let facts: string[] = [];
    let sources: ExternalCacheSourceRef[] = [];
    let publishedAt: number | undefined;

    if (opts.extractSummary) {
      try {
        const extracted = opts.extractSummary(params.rawResult, params.args);
        if (typeof extracted === "string") {
          if (extracted.trim()) summary = extracted.trim();
        } else if (extracted && typeof extracted === "object") {
          if (extracted.summary?.trim()) summary = extracted.summary.trim();
          if (Array.isArray(extracted.facts)) facts = extracted.facts;
          if (Array.isArray(extracted.sources)) sources = extracted.sources;
          publishedAt = extracted.publishedAt;
        }
      } catch {
        // Keep fallback truncated summary
      }
    }

    const argsText = Object.entries(params.args ?? {})
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    const normalizedQuery =
      normalizeCacheQuery(`${opts.topic ?? params.spec.name} ${argsText}`) ||
      normalizeCacheQuery(sourceName);
    const fetchedAt = params.now ?? Date.now();
    const contentHash = computeExternalCacheContentHash({
      sourceKind,
      sourceName,
      normalizedQuery,
      summary,
      facts,
      rawResult: params.serializedResult,
    });

    try {
      return this.upsert({
        sourceKind,
        sourceName,
        cacheKey,
        normalizedQuery,
        topic: opts.topic ?? params.spec.name,
        aliases: argsText ? [normalizeCacheQuery(argsText)] : [],
        summary,
        facts,
        rawResult: params.serializedResult,
        sources,
        indexForRag: opts.indexForRag ?? true,
        volatility: ttls.volatility,
        publishedAt,
        fetchedAt,
        softExpiresAt: fetchedAt + ttls.softMs,
        hardExpiresAt: fetchedAt + ttls.hardMs,
        contentHash,
      });
    } catch {
      return null;
    }
  }

  /**
   * Validates and persists an inline `<<<AI_WEB_CACHE>>>` block emitted after a `web_search` turn.
   */
  saveWebSearchResult(input: VerifyWebCacheInput): ExternalCacheEntry | null {
    const verified = parseAndVerifyWebCacheBlock({
      ...input,
      ttlOverrides: input.ttlOverrides ?? this.config.ttlOverrides,
    });
    if (!verified) return null;
    try {
      return this.upsert(verified);
    } catch {
      return null;
    }
  }

  /**
   * Exact cache-key lookup (useful for inspection or custom wrappers).
   */
  getByCacheKey(
    cacheKey: string,
    options?: { now?: number; includeExpired?: boolean; touch?: boolean }
  ): { entry: ExternalCacheEntry; freshness: ExternalCacheFreshness } | null {
    return this.store.getByCacheKey(cacheKey, options);
  }

  /**
   * Searches cached public web-search and tool/MCP entries.
   */
  search(options: {
    query: string;
    history?: Array<{ role: string; content: unknown }>;
    limit?: number;
    includeStale?: boolean;
    sourceKinds?: ExternalCacheSourceKind[];
    minScore?: number;
    now?: number;
  }): ScoredExternalCacheEntry[] {
    if (isTrivialExternalCacheQuery(options.query)) return [];
    const effectiveQuery = options.history
      ? expandKnowledgeQuery(options.query, options.history)
      : options.query;
    if (!effectiveQuery || !effectiveQuery.trim()) return [];
    const hits = this.store.search({
      query: effectiveQuery,
      limit: Math.max(1, options.limit ?? this.defaultLimit),
      now: options.now,
      includeStale: options.includeStale ?? this.defaultIncludeStale,
      sourceKinds: options.sourceKinds,
      ragOnly: true,
    });
    if (options.minScore !== undefined && options.minScore > 0) {
      return hits.filter((h) => h.score >= options.minScore!);
    }
    return hits;
  }

  /**
   * Builds the conservative `<retrieved_external_cache>` ephemeral context block.
   */
  buildContext(options: {
    query: string;
    history?: Array<{ role: string; content: unknown }>;
    limit?: number;
    maxTokens?: number;
    includeStale?: boolean;
    sourceKinds?: ExternalCacheSourceKind[];
    minScore?: number;
    now?: number;
  }): {
    formattedContext: string;
    entries: ScoredExternalCacheEntry[];
    injectedTokens: number;
  } {
    const candidates = this.search(options);
    const { formattedContext, selected } = formatExternalCacheContext(candidates, {
      maxTokens: options.maxTokens ?? this.defaultMaxTokens,
      tokenEstimator: this.tokenEstimator,
    });
    return {
      formattedContext,
      entries: selected,
      injectedTokens: formattedContext ? this.tokenEstimator(formattedContext) : 0,
    };
  }

  /**
   * Generates a standalone read-only tool (default: `"query_external_cache"`) separate from
   * authoritative `query_knowledge` so models clearly distinguish cached external data from docs.
   */
  createTool(options?: ExternalCacheToolOptions): ToolSpec {
    const toolSpec: ToolSpec = {
      name: options?.name ?? "query_external_cache",
      description:
        options?.description ??
        "Search the shared public external cache (previous verified web_search results and public tool/MCP outputs) with freshness labels and source URLs. If results are stale or insufficient, call web_search or the live tool to refresh.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords or question to look up in the public external cache.",
          },
          includeStale: {
            type: "boolean",
            description: "Whether to include stale entries alongside fresh ones.",
          },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          return { context: "", entries: [] };
        }
        const includeStale =
          typeof args.includeStale === "boolean"
            ? args.includeStale
            : (options?.includeStale ?? this.defaultIncludeStale);
        const res = this.buildContext({
          query,
          limit: options?.limit ?? this.defaultLimit,
          maxTokens: options?.maxTokens ?? this.defaultMaxTokens,
          includeStale,
          sourceKinds: options?.sourceKinds,
        });
        return {
          context: res.formattedContext,
          injectedTokens: res.injectedTokens,
          entries: res.entries.map((item) => ({
            id: item.entry.id,
            sourceKind: item.entry.sourceKind,
            sourceName: item.entry.sourceName,
            freshness: item.freshness,
            topic: item.entry.topic,
            fetchedAt: item.entry.fetchedAt,
            publishedAt: item.entry.publishedAt,
            sources: item.entry.sources,
            score: item.score,
          })),
        };
      },
    };

    Object.defineProperty(toolSpec, EXTERNAL_CACHE_TOOL_MARKER, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return toolSpec;
  }

  getById(id: string): ExternalCacheEntry | null {
    return this.store.getById(id);
  }

  delete(id: string): boolean {
    return this.store.delete(id);
  }

  clear(): number {
    return this.store.clear();
  }

  prune(options?: { now?: number; maxEntries?: number }): number {
    return this.store.prune({
      now: options?.now,
      maxEntries: options?.maxEntries ?? this.maxEntries,
    });
  }

  getStats(now?: number): ExternalCacheStats {
    return this.store.getStats(now);
  }

  close(): void {
    Promise.resolve(this.store.close()).catch(() => {});
  }
}
