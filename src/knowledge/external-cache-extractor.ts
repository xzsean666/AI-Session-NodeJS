import {
  MemoryStreamFilter,
  type MemoryStreamFilterResult,
} from "../memory/memory-stream-filter.js";
import {
  DEFAULT_EXTERNAL_CACHE_DEFAULTS,
  DEFAULT_WEB_CACHE_END_TAG,
  DEFAULT_WEB_CACHE_START_TAG,
  type ExternalCacheSourceRef,
  type ExternalCacheTtlWindow,
  type ExternalCacheWriteInput,
  type ExtractedWebCachePayload,
  type PersistedExternalCacheVolatility,
  type WebCacheBoundaryTags,
} from "../types/external-cache.js";
import type { SourceCitation, StreamSearchEvent } from "../types/provider.js";
import {
  computeExternalCacheContentHash,
  dedupeSources,
  looksRealtimeQuery,
  mergeAliases,
  normalizeCacheQuery,
  normalizeSourceUrl,
  parsePublishedAt,
  resolveExternalCacheTtls,
} from "./external-cache-utils.js";

function resolveWebCacheTags(boundaryTags?: WebCacheBoundaryTags): {
  startTag: string;
  endTag: string;
} {
  const baseStart = boundaryTags?.startTag ?? DEFAULT_WEB_CACHE_START_TAG;
  const baseEnd = boundaryTags?.endTag ?? DEFAULT_WEB_CACHE_END_TAG;
  if (boundaryTags?.nonce && boundaryTags.nonce.trim().length > 0) {
    const nonce = boundaryTags.nonce.trim();
    return {
      startTag: `${baseStart}:${nonce}`,
      endTag: `${baseEnd}:${nonce}`,
    };
  }
  return { startTag: baseStart, endTag: baseEnd };
}

/**
 * Creates a zero-leak streaming state machine that strips `<<<AI_WEB_CACHE>>>...<<<END_AI_WEB_CACHE>>>`
 * blocks across arbitrary chunk boundaries by reusing `MemoryStreamFilter`.
 */
export function createWebCacheStreamFilter(
  boundaryTags?: WebCacheBoundaryTags,
  maxCaptureChars?: number
): MemoryStreamFilter {
  const tags = resolveWebCacheTags(boundaryTags);
  return new MemoryStreamFilter({
    startTag: tags.startTag,
    endTag: tags.endTag,
    maxCaptureChars,
  });
}

/**
 * Non-streaming helper that strips `<<<AI_WEB_CACHE>>>...<<<END_AI_WEB_CACHE>>>` blocks
 * and returns clean user-facing text plus the captured JSON payload.
 */
export function stripWebCacheBlock(
  text: string,
  boundaryTags?: WebCacheBoundaryTags
): MemoryStreamFilterResult {
  const filter = createWebCacheStreamFilter(boundaryTags);
  const emitted = filter.push(text);
  const { flushed, result } = filter.finish();
  return {
    ...result,
    cleanText: emitted + flushed,
  };
}

/**
 * Builds the static, KV-cache-friendly inline instruction instructing the model to emit
 * a structured cache block ONLY when it actually triggered `web_search` in this turn.
 */
export function buildWebCacheExtractInstruction(options?: {
  boundaryTags?: WebCacheBoundaryTags;
  customExtractRules?: string;
}): string {
  const { startTag, endTag } = resolveWebCacheTags(options?.boundaryTags);
  const lines = [
    "Public Web Search Cache Output Rule (internal, hidden from user):",
    `ONLY if you actually invoked built-in web_search in THIS turn AND obtained reusable, objective, non-personal public facts, append a single hidden JSON block at the very end of your response wrapped in ${startTag} and ${endTag}.`,
    "Do NOT output this block when: (a) you did not invoke web_search, (b) the answer is realtime/ephemeral (weather, stock prices, exchange rates, live scores, flight status, live availability/wait times, 'today/now/tonight/open now'), (c) the facts depend on the user's private context, or (d) the turn compares multiple distinct entities without a single primary subject (emit only the single primary entity or omit).",
    `Schema inside ${startTag}...${endTag}:`,
    '{"topic":"concise topic","subject":"canonical entity + branch/location/version","aliases":["optional alternate/localized/English name"],"queries":["search query"],"summary":"context-free objective summary","facts":["short verifiable fact with scope/conditions"],"volatility":"short|medium|evergreen|realtime","publishedAt":"YYYY-MM-DD or null","sources":["https://..."],"isPublic":true}',
    "Quality rule: Include exact branch/location/version in `subject`, add common localized/English equivalents in `aliases` for the SAME entity only, keep `facts` concise and conditional (e.g. branch-specific vs general FAQ), and copy only exact URLs returned by web_search in this turn that belong to this `subject`.",
    "Volatility guide: 'realtime' (live/volatile, skip), 'short' (news/recent patches/events), 'medium' (docs/APIs/pricing/policies), 'evergreen' (stable concepts/history/algorithms).",
  ];
  if (options?.customExtractRules?.trim()) {
    lines.push(`Additional rules: ${options.customExtractRules.trim()}`);
  }
  return lines.join("\n");
}

function unwrapJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * Collects verified URLs emitted by provider-level `web_search` events and citations.
 */
export function collectVerifiedSearchSources(
  searchEvents?: StreamSearchEvent[],
  citations?: SourceCitation[]
): Map<string, ExternalCacheSourceRef> {
  const map = new Map<string, ExternalCacheSourceRef>();

  const register = (url: string, title?: string) => {
    const norm = normalizeSourceUrl(url);
    if (!norm) return;
    const cleanTitle = title && title.trim() ? title.trim() : undefined;
    const existing = map.get(norm);
    if (!existing) {
      map.set(norm, { url: url.trim(), ...(cleanTitle ? { title: cleanTitle } : {}) });
    } else if (!existing.title && cleanTitle) {
      existing.title = cleanTitle;
    }
  };

  if (citations) {
    for (const c of citations) {
      if (c?.url) register(c.url, c.title);
    }
  }
  if (searchEvents) {
    for (const ev of searchEvents) {
      if (ev?.sources) {
        for (const s of ev.sources) {
          if (s?.url) register(s.url, s.title);
        }
      }
    }
  }

  return map;
}

/**
 * Collects all search queries issued by built-in `web_search` events in this turn.
 */
export function collectSearchEventQueries(searchEvents?: StreamSearchEvent[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (!searchEvents) return out;
  for (const ev of searchEvents) {
    const candidates = [ev.query, ...(ev.queries ?? [])];
    for (const q of candidates) {
      if (typeof q !== "string") continue;
      const trimmed = q.trim();
      if (!trimmed) continue;
      const norm = normalizeCacheQuery(trimmed);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(trimmed);
    }
  }
  return out;
}

export interface VerifyWebCacheInput {
  capturedJson: string | null | undefined;
  truncated?: boolean;
  userQuery: string;
  searchEvents?: StreamSearchEvent[];
  citations?: SourceCitation[];
  ttlOverrides?: Partial<Record<PersistedExternalCacheVolatility, ExternalCacheTtlWindow>>;
  now?: number;
}

/**
 * Parses and validates an inline `<<<AI_WEB_CACHE>>>` JSON payload into a safe write input.
 *
 * Enforces four reliability guardrails (all fail-open returning `null`):
 * 1. Real search check: turn MUST contain `searchEvents` or `citations`.
 * 2. Publicness gate: `isPublic === false` is rejected.
 * 3. Volatility & realtime query gate: `realtime` or live keywords are rejected.
 * 4. URL whitelist intersection: only URLs actually returned in this turn are persisted.
 */
export function parseAndVerifyWebCacheBlock(
  input: VerifyWebCacheInput
): ExternalCacheWriteInput | null {
  if (!input.capturedJson || input.truncated) {
    return null;
  }

  const hasSearchEvents = Boolean(input.searchEvents && input.searchEvents.length > 0);
  const hasCitations = Boolean(input.citations && input.citations.length > 0);
  if (!hasSearchEvents && !hasCitations) {
    // Guardrail 1: model emitted block without actually running web_search
    return null;
  }

  let parsed: ExtractedWebCachePayload;
  try {
    const obj = JSON.parse(unwrapJsonPayload(input.capturedJson));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return null;
    }
    parsed = obj as ExtractedWebCachePayload;
  } catch {
    return null;
  }

  // Guardrail 2: reject private/context-bound summaries
  if (parsed.isPublic === false) {
    return null;
  }

  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  if (summary.length < 10) {
    return null;
  }

  const searchQueries = collectSearchEventQueries(input.searchEvents);
  const payloadQueries = Array.isArray(parsed.queries)
    ? parsed.queries.filter((q): q is string => typeof q === "string" && q.trim().length > 0)
    : [];
  const topic =
    typeof parsed.topic === "string" && parsed.topic.trim().length > 0
      ? parsed.topic.trim()
      : undefined;
  const subject =
    typeof parsed.subject === "string" && parsed.subject.trim().length > 0
      ? parsed.subject.trim()
      : undefined;

  const primaryQuery = searchQueries[0] || payloadQueries[0] || topic || input.userQuery;
  const normalizedQuery = normalizeCacheQuery(primaryQuery);
  if (!normalizedQuery) {
    return null;
  }

  // Guardrail 3: realtime query & volatility filter
  const rawVolatility = parsed.volatility;
  const volatility =
    rawVolatility === "realtime" ||
    rawVolatility === "short" ||
    rawVolatility === "medium" ||
    rawVolatility === "evergreen"
      ? rawVolatility
      : "short";

  if (
    volatility === "realtime" ||
    looksRealtimeQuery(primaryQuery) ||
    (topic ? looksRealtimeQuery(topic) : false)
  ) {
    return null;
  }

  const ttls = resolveExternalCacheTtls({
    volatility,
    ttlOverrides: input.ttlOverrides,
    defaultVolatility: "short",
  });
  if (!ttls) {
    return null;
  }

  // Guardrail 4: intersect declared URLs with provider-verified sources
  const verifiedMap = collectVerifiedSearchSources(input.searchEvents, input.citations);
  let verifiedSources: ExternalCacheSourceRef[] = [];
  if (Array.isArray(parsed.sources) && parsed.sources.length > 0 && verifiedMap.size > 0) {
    const matched: ExternalCacheSourceRef[] = [];
    for (const rawUrl of parsed.sources) {
      if (typeof rawUrl !== "string") continue;
      const norm = normalizeSourceUrl(rawUrl);
      const ref = norm ? verifiedMap.get(norm) : undefined;
      if (ref) matched.push(ref);
    }
    verifiedSources = dedupeSources(matched, DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxSources);
  }
  if (verifiedSources.length === 0 && verifiedMap.size === 1 && !Array.isArray(parsed.sources)) {
    verifiedSources = dedupeSources(
      Array.from(verifiedMap.values()),
      DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxSources
    );
  }

  const facts = Array.isArray(parsed.facts)
    ? parsed.facts
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .map((f) => f.trim())
        .slice(0, DEFAULT_EXTERNAL_CACHE_DEFAULTS.maxFacts)
    : [];

  const payloadAliases = Array.isArray(parsed.aliases)
    ? parsed.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];

  const aliases = mergeAliases(
    [],
    [...payloadAliases, ...searchQueries.slice(1), ...payloadQueries, input.userQuery, topic],
    normalizedQuery
  );

  const fetchedAt = input.now ?? Date.now();
  const publishedAt = parsePublishedAt(parsed.publishedAt);
  const contentHash = computeExternalCacheContentHash({
    sourceKind: "web_search",
    sourceName: "web_search",
    normalizedQuery,
    subject,
    summary,
    facts,
  });

  return {
    sourceKind: "web_search",
    sourceName: "web_search",
    normalizedQuery,
    topic,
    subject,
    aliases,
    summary,
    facts,
    sources: verifiedSources,
    indexForRag: true,
    volatility: ttls.volatility,
    publishedAt,
    fetchedAt,
    softExpiresAt: fetchedAt + ttls.softMs,
    hardExpiresAt: fetchedAt + ttls.hardMs,
    contentHash,
  };
}
