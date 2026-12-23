import type { IProvider } from "../provider/provider.js";
import type { KbRouteMatch, KbRouteOptions, KbRouteResult, KbSourceInfo } from "../types/knowledge.js";
import { extractTextFromContent } from "../types/message.js";

const ALIAS_CLAUSE_RE = /\(\s*aliases:\s*([^)]+)\)/i;
const GROUP_CLAUSE_RE = /\[\s*group:\s*([^\]]+)\]/i;

function normalizeForMatch(text: string): string {
  return text
    .replace(/[\u2010-\u2015]/g, "-")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function stripIdPrefix(kbId: string): string {
  const dash = kbId.indexOf("-");
  const under = kbId.indexOf("_");
  const sep =
    dash > 0 && under > 0 ? Math.min(dash, under) : Math.max(dash, under);
  if (sep > 0 && sep <= 10 && sep < kbId.length - 1) {
    return kbId.slice(sep + 1);
  }
  return kbId;
}

function extractEmbeddedAliases(description?: string): string[] {
  if (!description) return [];
  const m = description.match(ALIAS_CLAUSE_RE);
  if (!m) return [];
  return m[1]
    .split(/[,，、;；]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractEmbeddedGroups(description?: string): string[] {
  if (!description) return [];
  const m = description.match(GROUP_CLAUSE_RE);
  if (!m) return [];
  return m[1]
    .split("/")
    .map((s) => normalizeForMatch(s))
    .filter((s) => s.length >= 2);
}

function splitTokens(text: string): string[] {
  return normalizeForMatch(text)
    .split(/[\s\-_./,:;，。！？、()（）[\]【】"']+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

const GENERIC_DESC_WORDS = new Set([
  "the", "and", "for", "with", "from", "about", "that", "this", "are", "was",
  "documentation", "docs", "guide", "notes", "info", "information", "knowledge",
  "base", "menu", "phone", "address", "hours", "price", "prices", "policy",
  "aliases", "alias", "restaurant", "store", "shop", "official",
]);

function scoreSourceAgainstText(
  source: KbSourceInfo,
  normalizedText: string,
  extraAliases: string[]
): { score: number; matchedBy: Set<"id" | "group" | "title" | "alias" | "description"> } {
  let score = 0;
  const matchedBy = new Set<"id" | "group" | "title" | "alias" | "description">();
  if (!normalizedText) return { score, matchedBy };

  const idNorm = normalizeForMatch(source.id);
  const idBare = normalizeForMatch(stripIdPrefix(source.id));
  const idSpaced = idBare.replace(/[-_]+/g, " ");

  if (idNorm.length >= 3 && normalizedText.includes(idNorm)) {
    score += 12;
    matchedBy.add("id");
  } else if (idBare.length >= 3 && normalizedText.includes(idBare)) {
    score += 10;
    matchedBy.add("id");
  } else if (idSpaced.length >= 3 && idSpaced !== idBare && normalizedText.includes(idSpaced)) {
    score += 10;
    matchedBy.add("id");
  }

  // Nested group path boost (e.g. "[group: tokyo]" differentiates Tokyo vs Osaka branches)
  for (const g of extractEmbeddedGroups(source.description)) {
    if (normalizedText.includes(g)) {
      score += 5;
      matchedBy.add("group");
    }
  }

  if (source.title) {
    const titleNorm = normalizeForMatch(source.title);
    if (titleNorm.length >= 2 && normalizedText.includes(titleNorm)) {
      score += 12;
      matchedBy.add("title");
    } else {
      const titleTokens = splitTokens(titleNorm).filter((t) => !GENERIC_DESC_WORDS.has(t));
      let tokenHits = 0;
      for (const tok of titleTokens) {
        if (tok.length >= 3 && normalizedText.includes(tok)) {
          tokenHits++;
        }
      }
      if (tokenHits > 0) {
        score += Math.min(8, tokenHits * 3);
        matchedBy.add("title");
      }
    }
  }

  const allAliases = new Set<string>([
    ...extractEmbeddedAliases(source.description),
    ...extraAliases,
  ]);
  for (const alias of allAliases) {
    const normAlias = normalizeForMatch(alias);
    if (normAlias.length >= 2 && normalizedText.includes(normAlias)) {
      score += 11;
      matchedBy.add("alias");
      break;
    }
  }

  if (source.description) {
    const cleanDesc = source.description
      .replace(ALIAS_CLAUSE_RE, " ")
      .replace(GROUP_CLAUSE_RE, " ");
    const descTokens = Array.from(new Set(splitTokens(cleanDesc))).filter(
      (t) => t.length >= 3 && !GENERIC_DESC_WORDS.has(t)
    );
    let descHits = 0;
    for (const tok of descTokens) {
      if (normalizedText.includes(tok)) {
        descHits++;
        if (descHits >= 4) break;
      }
    }
    if (descHits > 0) {
      score += descHits * 1.5;
      matchedBy.add("description");
    }
  }

  return { score, matchedBy };
}

async function pickKbsWithLlm(
  provider: IProvider,
  model: string | undefined,
  query: string,
  sources: KbSourceInfo[],
  maxKbs: number
): Promise<string[]> {
  if (sources.length === 0 || sources.length > 40) return [];
  const catalog = sources
    .map((s) => `- ${s.id}: ${s.title ?? s.id}${s.description ? ` — ${s.description}` : ""}`)
    .join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const resp = await provider.chat({
      model,
      system: [
        `Select up to ${maxKbs} knowledge base IDs that match the user's question.`,
        "Return ONLY a JSON array of exact IDs from the list, or [] if none clearly match.",
        "Do not guess unrelated entities.",
      ].join(" "),
      messages: [
        {
          role: "user",
          content: `Available knowledge bases:\n${catalog}\n\nQuestion: ${query}`,
        },
      ],
      temperature: 0,
      signal: controller.signal,
      customOptions: { noCache: true },
    });

    const match = (resp.content ?? "").match(/\[[\s\S]*?\]/);
    if (!match) return [];
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    const allowed = new Set(sources.map((s) => s.id));
    return parsed
      .filter((item): item is string => typeof item === "string" && allowed.has(item))
      .slice(0, maxKbs);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deterministic, history-aware entity router that narrows a query down to the matching
 * isolated KB source(s) (e.g. a single restaurant), preventing cross-entity BM25 overlap.
 */
export async function routeKnowledgeBases(
  sources: KbSourceInfo[],
  options: KbRouteOptions,
  registeredAliases?: Map<string, string[]>
): Promise<KbRouteResult> {
  const maxKbs = Math.max(1, options.maxKbs ?? 2);
  const minScore = options.minScore ?? 1;

  if (sources.length === 0) {
    return { kbs: [], matched: [] };
  }

  const normalizedQuery = normalizeForMatch(options.query);
  const candidates: KbRouteMatch[] = [];

  for (const source of sources) {
    const extras = [
      ...(registeredAliases?.get(source.id) ?? []),
      ...(options.aliases?.[source.id] ?? []),
    ];
    const direct = scoreSourceAgainstText(source, normalizedQuery, extras);
    if (direct.score >= minScore) {
      candidates.push({
        kbId: source.id,
        title: source.title,
        score: direct.score,
        matchedBy: Array.from(direct.matchedBy),
      });
    }
  }

  // Follow-up continuity: if the current turn omits the entity name (e.g. "菜单和电话呢？"),
  // inspect recent conversation messages from newest to oldest to stay locked on that entity.
  if (candidates.length === 0 && options.history && options.history.length > 0) {
    const recent = options.history.slice(-6).reverse();
    for (let i = 0; i < recent.length; i++) {
      const msgText = normalizeForMatch(extractTextFromContent(recent[i].content));
      if (!msgText || msgText === normalizedQuery) continue;

      const histHits: KbRouteMatch[] = [];
      for (const source of sources) {
        const extras = [
          ...(registeredAliases?.get(source.id) ?? []),
          ...(options.aliases?.[source.id] ?? []),
        ];
        const scored = scoreSourceAgainstText(source, msgText, extras);
        // Require a strong entity signal (id, title, or alias) for history carry-over
        const hasStrongHit =
          scored.matchedBy.has("id") ||
          scored.matchedBy.has("title") ||
          scored.matchedBy.has("alias");
        if (hasStrongHit && scored.score >= Math.max(minScore, 8)) {
          histHits.push({
            kbId: source.id,
            title: source.title,
            score: scored.score * Math.max(0.5, 1 - i * 0.1),
            matchedBy: [...Array.from(scored.matchedBy), "history"],
          });
        }
      }
      if (histHits.length > 0) {
        candidates.push(...histHits);
        break;
      }
    }
  }

  // Optional fast-LLM tie-breaker when deterministic matching found nothing
  if (candidates.length === 0 && options.routerProvider) {
    const picked = await pickKbsWithLlm(
      options.routerProvider,
      options.routerModel,
      options.query,
      sources,
      maxKbs
    );
    for (let i = 0; i < picked.length; i++) {
      const src = sources.find((s) => s.id === picked[i]);
      if (src) {
        candidates.push({
          kbId: src.id,
          title: src.title,
          score: 5 - i * 0.1,
          matchedBy: ["llm"],
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates.slice(0, maxKbs);

  if (top.length > 0) {
    return {
      kbs: top.map((m) => m.kbId),
      matched: top,
    };
  }

  if (options.fallbackToAll) {
    return {
      kbs: sources.slice(0, maxKbs).map((s) => s.id),
      matched: [],
    };
  }

  return { kbs: [], matched: [] };
}

/**
 * Runs deterministic routing first and invokes `transformQuery` at most once when:
 * - no KB matched, OR
 * - the query contains non-ASCII text and the top hit matched neither `group` nor `alias`
 *   (e.g. `"東京 ichiran"` tying Tokyo vs Osaka branches on `"ichiran"`).
 *
 * Returns `transformedQuery` so callers can reuse it without invoking `transformQuery` twice.
 */
export async function routeKnowledgeBasesWithFallback(
  sources: KbSourceInfo[],
  options: KbRouteOptions,
  context: {
    transformQuery?: (
      query: string,
      ctx: { kbs: string[]; readTags: string[]; history?: Array<{ role: string; content: unknown }> }
    ) => Promise<string> | string;
    readTags?: string[];
  },
  registeredAliases?: Map<string, string[]>
): Promise<{ routed: KbRouteResult; transformedQuery?: string }> {
  let routed = await routeKnowledgeBases(sources, options, registeredAliases);
  const rawQuery = options.query.trim();
  if (!context.transformQuery || !rawQuery) {
    return { routed };
  }

  const topHit = routed.matched[0];
  const hasNonAscii = /[^\x00-\x7F]/.test(rawQuery);
  const needsFallback =
    routed.kbs.length === 0 ||
    (hasNonAscii &&
      topHit !== undefined &&
      !topHit.matchedBy.includes("group") &&
      !topHit.matchedBy.includes("alias"));

  if (!needsFallback) {
    return { routed };
  }

  let transformedQuery: string | undefined;
  try {
    const res = await context.transformQuery(rawQuery, {
      kbs: sources.map((s) => s.id),
      readTags: context.readTags ?? [],
      history: options.history,
    });
    if (typeof res === "string" && res.trim().length > 0) {
      transformedQuery = res.trim();
      if (transformedQuery.toLowerCase() !== rawQuery.toLowerCase()) {
        const retried = await routeKnowledgeBases(
          sources,
          { ...options, query: transformedQuery },
          registeredAliases
        );
        const rawTopScore = topHit?.score ?? 0;
        const retriedTopScore = retried.matched[0]?.score ?? 0;
        if (retried.kbs.length > 0 && (routed.kbs.length === 0 || retriedTopScore > rawTopScore)) {
          routed = retried;
        }
      }
    }
  } catch {
    // fail-open
  }

  return { routed, transformedQuery };
}
