import type {
  KeywordExpandConfig,
  KeywordExpandResponse,
  KeywordExpandTerm,
  KnowledgeChunkInput,
  KnowledgeChunkRecord,
  KnowledgePool,
  KnowledgeQueryTransformFn,
  KnowledgeVectorSearchFn,
} from "../types/knowledge.js";
import type { MemoryQueryTransformFn } from "../types/memory.js";
import { InvalidRequestError } from "../types/errors.js";

const TRIVIAL_GREETING_RE =
  /^(?:hi|hello|hey|ok|okay|thanks|thank you|thx|yes|no|你好|您好|谢谢|好的|收到|嗯|啊|こんにちは|ありがとう|はい|いいえ)[!！?？。.、\s]*$/i;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new InvalidRequestError("keywordExpand.baseUrl must be a non-empty URL string");
  }
  return trimmed;
}

function normalizeCacheKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

function mergeUniqueTerms(parts: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.join(" ").trim();
}

export interface RemoteKeywordExpander {
  /** Calls `POST /v1/expand` (with LRU + TTL caching, fail-open). Returns `""` on skip/error. */
  expand(query: string): Promise<KeywordExpandResponse>;
  /** Returns space-separated expanded keywords suitable for `transformQuery`. Fail-open. */
  expandForTransform(query: string): Promise<string>;
  /** Calls `POST /v1/terms/ingest` to add terms/aliases into the remote service. Fail-open. */
  ingest(
    terms: Array<string | { term: string; lang?: string; source?: string }>,
    options?: { namespace?: string }
  ): Promise<number>;
  /** Calls `POST /v1/embed` to fetch normalized embedding vectors. Fail-open (`[]` on error). */
  embed(texts: string[], kind?: "query" | "passage"): Promise<number[][]>;
  /** Calls `POST /v1/kb/upsert` to index KB/tag chunks for hybrid semantic search. Fail-open. */
  upsertKbChunks(input: {
    pool: KnowledgePool;
    sourceId: string;
    docId: string;
    scope?: string;
    tags?: string[];
    chunks: KnowledgeChunkInput[];
  }): Promise<number>;
  /** Calls `POST /v1/kb/delete` to remove indexed chunks. Fail-open. */
  deleteKbChunks(input: {
    pool: KnowledgePool;
    sourceId?: string;
    docId?: string;
    scope?: string;
  }): Promise<number>;
  /** Runtime-agnostic `KnowledgeVectorSearchFn` backed by `POST /v1/kb/search` (fail-open). */
  vectorSearch: KnowledgeVectorSearchFn;
  /** Clears the in-memory expansion cache. */
  clearCache(): void;
}

/**
 * Creates a zero-dependency, runtime-agnostic, fail-open HTTP client for
 * `keyword-semantic-service` (`POST /v1/expand`, `POST /v1/terms/ingest`).
 * Compatible with Node.js, Cloudflare Workers, Deno, and Bun.
 */
export function createRemoteKeywordExpander(config: KeywordExpandConfig): RemoteKeywordExpander {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const apiKey = config.apiKey?.trim() || "";
  const namespace = config.namespace?.trim() || "default";
  const includeShared = config.includeShared ?? true;
  const langs = config.langs?.map((l) => l.trim().toLowerCase()).filter(Boolean);
  const topK = Math.max(1, config.topK ?? 6);
  const perLang = config.perLang !== undefined ? Math.max(1, config.perLang) : undefined;
  const minScore = config.minScore;
  const autoIngest = config.autoIngest ?? false;
  const timeoutMs = Math.max(50, config.timeoutMs ?? 600);
  const vectorMinScore = config.vectorMinScore ?? 0.3;
  const cacheSize = Math.max(0, config.cacheSize ?? 512);
  const cacheTtlMs = Math.max(0, config.cacheTtlMs ?? 10 * 60 * 1000);
  const minLength = Math.max(1, config.minLength ?? 2);
  const fetchFn = config.fetch ?? globalThis.fetch;

  const cache = new Map<string, { value: KeywordExpandResponse; expiresAt: number }>();

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  };

  const getCached = (key: string): KeywordExpandResponse | undefined => {
    if (cacheSize === 0) return undefined;
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (cacheTtlMs > 0 && Date.now() > hit.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, hit);
    return hit.value;
  };

  const setCached = (key: string, value: KeywordExpandResponse): void => {
    if (cacheSize === 0) return;
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= cacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, {
      value,
      expiresAt: cacheTtlMs > 0 ? Date.now() + cacheTtlMs : Number.POSITIVE_INFINITY,
    });
  };

  const reportError = (err: unknown): void => {
    if (!config.onError) return;
    try {
      config.onError(err);
    } catch {
      // fail-open
    }
  };

  const expand = async (query: string): Promise<KeywordExpandResponse> => {
    const trimmed = typeof query === "string" ? query.trim() : "";
    if (!trimmed || trimmed.length < minLength || TRIVIAL_GREETING_RE.test(trimmed)) {
      return { terms: [], expandedQuery: "" };
    }

    const cacheKey = normalizeCacheKey(trimmed);
    const cached = getCached(cacheKey);
    if (cached) {
      return cached;
    }

    if (typeof fetchFn !== "function") {
      return { terms: [], expandedQuery: "" };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload: Record<string, unknown> = {
        query: trimmed,
        namespace,
        includeShared,
        topK,
        autoIngest,
      };
      if (langs && langs.length > 0) payload.langs = langs;
      if (perLang !== undefined) payload.perLang = perLang;
      if (minScore !== undefined) payload.minScore = minScore;

      const resp = await fetchFn(`${baseUrl}/v1/expand`, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!resp.ok) {
        reportError(new Error(`keywordExpand HTTP ${resp.status}`));
        return { terms: [], expandedQuery: "" };
      }

      const data = (await resp.json()) as Partial<KeywordExpandResponse>;
      const terms: KeywordExpandTerm[] = Array.isArray(data.terms)
        ? data.terms.filter(
            (t): t is KeywordExpandTerm =>
              Boolean(t) && typeof t.term === "string" && t.term.trim().length > 0
          )
        : [];
      const expandedQuery =
        typeof data.expandedQuery === "string" && data.expandedQuery.trim().length > 0
          ? data.expandedQuery.trim()
          : mergeUniqueTerms(terms.map((t) => t.term));

      const result: KeywordExpandResponse = {
        modelVersion: typeof data.modelVersion === "string" ? data.modelVersion : undefined,
        terms,
        expandedQuery,
        ingested: typeof data.ingested === "number" ? data.ingested : undefined,
      };
      setCached(cacheKey, result);
      return result;
    } catch (err) {
      reportError(err);
      return { terms: [], expandedQuery: "" };
    } finally {
      clearTimeout(timer);
    }
  };

  const expandForTransform = async (query: string): Promise<string> => {
    const res = await expand(query);
    return res.expandedQuery || query.trim();
  };

  const ingest = async (
    terms: Array<string | { term: string; lang?: string; source?: string }>,
    options?: { namespace?: string }
  ): Promise<number> => {
    if (!Array.isArray(terms) || terms.length === 0 || typeof fetchFn !== "function") {
      return 0;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 3000));
    try {
      const resp = await fetchFn(`${baseUrl}/v1/terms/ingest`, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({
          namespace: options?.namespace?.trim() || namespace,
          terms,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        reportError(new Error(`keywordExpand ingest HTTP ${resp.status}`));
        return 0;
      }
      const data = (await resp.json()) as { ingested?: number };
      return typeof data.ingested === "number" ? data.ingested : 0;
    } catch (err) {
      reportError(err);
      return 0;
    } finally {
      clearTimeout(timer);
    }
  };

  const embed = async (texts: string[], kind: "query" | "passage" = "query"): Promise<number[][]> => {
    if (!Array.isArray(texts) || texts.length === 0 || typeof fetchFn !== "function") {
      return [];
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 3000));
    try {
      const resp = await fetchFn(`${baseUrl}/v1/embed`, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({ texts, kind }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        reportError(new Error(`keywordExpand embed HTTP ${resp.status}`));
        return [];
      }
      const data = (await resp.json()) as { embeddings?: number[][] };
      return Array.isArray(data.embeddings) ? data.embeddings : [];
    } catch (err) {
      reportError(err);
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  const upsertKbChunks: RemoteKeywordExpander["upsertKbChunks"] = async (input) => {
    if (typeof fetchFn !== "function") return 0;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 5000));
    try {
      const resp = await fetchFn(`${baseUrl}/v1/kb/upsert`, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({
          namespace,
          pool: input.pool,
          sourceId: input.sourceId,
          docId: input.docId,
          scope: input.scope,
          tags: input.tags,
          chunks: input.chunks.map((c) => ({
            heading: c.heading,
            content: c.content,
            tokens: c.tokens,
          })),
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        reportError(new Error(`keywordExpand kb/upsert HTTP ${resp.status}`));
        return 0;
      }
      const data = (await resp.json()) as { upserted?: number };
      return typeof data.upserted === "number" ? data.upserted : 0;
    } catch (err) {
      reportError(err);
      return 0;
    } finally {
      clearTimeout(timer);
    }
  };

  const deleteKbChunks: RemoteKeywordExpander["deleteKbChunks"] = async (input) => {
    if (typeof fetchFn !== "function") return 0;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 3000));
    try {
      const resp = await fetchFn(`${baseUrl}/v1/kb/delete`, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({
          namespace,
          pool: input.pool,
          sourceId: input.sourceId,
          docId: input.docId,
          scope: input.scope,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        reportError(new Error(`keywordExpand kb/delete HTTP ${resp.status}`));
        return 0;
      }
      const data = (await resp.json()) as { deleted?: number };
      return typeof data.deleted === "number" ? data.deleted : 0;
    } catch (err) {
      reportError(err);
      return 0;
    } finally {
      clearTimeout(timer);
    }
  };

  const vectorSearch: KnowledgeVectorSearchFn = async (query, limit, filter) => {
    const trimmed = typeof query === "string" ? query.trim() : "";
    if (!trimmed || typeof fetchFn !== "function") {
      return [];
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload: Record<string, unknown> = {
        namespace,
        pool: filter.pool,
        query: trimmed,
        limit: Math.max(1, limit),
        minScore: vectorMinScore,
      };
      if (filter.kbs !== undefined) payload.kbs = filter.kbs;
      if (filter.scopes !== undefined) payload.scopes = filter.scopes;

      const resp = await fetchFn(`${baseUrl}/v1/kb/search`, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!resp.ok) {
        reportError(new Error(`keywordExpand kb/search HTTP ${resp.status}`));
        return [];
      }
      const data = (await resp.json()) as { chunks?: KnowledgeChunkRecord[] };
      return Array.isArray(data.chunks) ? data.chunks : [];
    } catch (err) {
      reportError(err);
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    expand,
    expandForTransform,
    ingest,
    embed,
    upsertKbChunks,
    deleteKbChunks,
    vectorSearch,
    clearCache: () => cache.clear(),
  };
}

/**
 * Composes an existing `KnowledgeQueryTransformFn` with the remote keyword expander.
 * Both receive the original query so caches stay warm and neither drops the other's terms.
 */
export function composeKnowledgeTransformQuery(
  existing: KnowledgeQueryTransformFn | undefined,
  expander: RemoteKeywordExpander
): KnowledgeQueryTransformFn {
  if (!existing) {
    return (query) => expander.expandForTransform(query);
  }
  return async (query, context) => {
    const [a, b] = await Promise.all([
      Promise.resolve()
        .then(() => existing(query, context))
        .catch(() => ""),
      expander.expandForTransform(query).catch(() => ""),
    ]);
    const cleanOrig = query.trim().toLowerCase();
    const additions: string[] = [];
    if (typeof a === "string" && a.trim() && a.trim().toLowerCase() !== cleanOrig) {
      additions.push(a.trim());
    }
    if (typeof b === "string" && b.trim() && b.trim().toLowerCase() !== cleanOrig) {
      additions.push(b.trim());
    }
    return additions.length > 0 ? mergeUniqueTerms(additions) : query.trim();
  };
}

/**
 * Composes an existing `MemoryQueryTransformFn` with the remote keyword expander.
 */
export function composeMemoryTransformQuery(
  existing: MemoryQueryTransformFn | undefined,
  expander: RemoteKeywordExpander
): MemoryQueryTransformFn {
  if (!existing) {
    return (query) => expander.expandForTransform(query);
  }
  return async (query, context) => {
    const [a, b] = await Promise.all([
      Promise.resolve()
        .then(() => existing(query, context))
        .catch(() => ""),
      expander.expandForTransform(query).catch(() => ""),
    ]);
    const cleanOrig = query.trim().toLowerCase();
    const additions: string[] = [];
    if (typeof a === "string" && a.trim() && a.trim().toLowerCase() !== cleanOrig) {
      additions.push(a.trim());
    }
    if (typeof b === "string" && b.trim() && b.trim().toLowerCase() !== cleanOrig) {
      additions.push(b.trim());
    }
    return additions.length > 0 ? mergeUniqueTerms(additions) : query.trim();
  };
}
