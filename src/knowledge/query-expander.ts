import type { IProvider } from "../provider/provider.js";
import type { MemoryExtractLanguage } from "../types/memory.js";

export interface QueryExpanderOptions {
  /**
   * Optional LLM provider (ideally a small/fast model) used only when fast-path
   * rules (short/greeting, pure ASCII, glossary-only, or LRU cache) do not suffice.
   */
  provider?: IProvider;
  /** Optional model override passed to `provider.chat()`. */
  model?: string;
  /** Target pivot/index language for expansion (default: `"English"`). */
  targetLanguage?: string;
  /**
   * Optional deterministic term/alias dictionary applied at zero latency before any LLM call.
   * Example: `{ "返金": ["refund", "return policy"], "报销": "expense reimbursement" }`.
   */
  glossary?: Record<string, string | string[]>;
  /** Maximum cached query expansions in the in-memory LRU map (default: `256`). */
  cacheSize?: number;
  /** Timeout for the optional LLM expansion call in milliseconds (default: `1500`). */
  timeoutMs?: number;
  /** Skip LLM call when the query is already pure ASCII / target-script text (default: `true`). */
  skipAscii?: boolean;
  /** Minimum trimmed query length eligible for LLM expansion (default: `2`). */
  minLength?: number;
  /** Keep the original query tokens inside the returned string (default: `false`, since `searchKnowledge` and `MemoryRetriever` already preserve the original query via dual-path retrieval). */
  preserveOriginal?: boolean;
}

const ASCII_ONLY_RE = /^[\x00-\x7F]+$/;
const TRIVIAL_GREETING_RE =
  /^(?:hi|hello|hey|ok|okay|thanks|thank you|thx|yes|no|你好|您好|谢谢|好的|收到|嗯|啊|こんにちは|ありがとう|はい|いいえ)[!！?？。.、\s]*$/i;

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function sanitizeExpandedOutput(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-z]*\s*|```/gi, " "))
    .replace(/[\r\n]+/g, " ")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function mergeUniqueTerms(original: string, additions: string[], preserveOriginal: boolean): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const pushText = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(clean);
  };

  if (preserveOriginal) {
    pushText(original);
  }
  for (const item of additions) {
    pushText(item);
  }
  return parts.join(" ").trim();
}

/**
 * Creates a lightweight, runtime-agnostic, fail-open query expander compatible with both
 * `knowledge.transformQuery` and `memory.retrieval.transformQuery`.
 *
 * Optimizations:
 * 1. Trivial greeting / short-query skip (0ms).
 * 2. Deterministic zero-latency glossary expansion (<0.1ms).
 * 3. Bounded in-memory LRU cache (0ms on repeat queries).
 * 4. Pure-ASCII fast-path skip so English queries never trigger an LLM call.
 * 5. Timeout-guarded, fail-open LLM keyword + synonym expansion preserving IDs/proper nouns.
 */
export function createQueryExpander(
  options: QueryExpanderOptions = {}
): (query: string) => Promise<string> {
  const targetLanguage = options.targetLanguage?.trim() || "English";
  const cacheSize = Math.max(0, options.cacheSize ?? 256);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 1500);
  const skipAscii = options.skipAscii ?? true;
  const minLength = Math.max(1, options.minLength ?? 2);
  const preserveOriginal = options.preserveOriginal ?? false;

  const glossaryEntries: Array<{ needle: string; terms: string[] }> = [];
  if (options.glossary) {
    for (const [k, v] of Object.entries(options.glossary)) {
      const needle = k.trim().toLowerCase();
      if (!needle) continue;
      const terms = (Array.isArray(v) ? v : [v]).map((t) => t.trim()).filter(Boolean);
      if (terms.length > 0) {
        glossaryEntries.push({ needle, terms });
      }
    }
  }

  const cache = new Map<string, string>();
  const getCached = (key: string): string | undefined => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
    }
    return hit;
  };
  const setCached = (key: string, value: string): void => {
    if (cacheSize === 0) return;
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= cacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  };

  const applyGlossary = (query: string): string[] => {
    if (glossaryEntries.length === 0) return [];
    const lower = query.toLowerCase();
    const out: string[] = [];
    for (const entry of glossaryEntries) {
      if (lower.includes(entry.needle)) {
        out.push(...entry.terms);
      }
    }
    return out;
  };

  const systemPrompt = [
    `Translate the user's question into ${targetLanguage} ONLY and output concise ${targetLanguage} search keywords plus 2-3 close synonyms for BM25 lexical search.`,
    `Never reply in the source language unless it is already ${targetLanguage}.`,
    "Preserve product names, codes, IDs, SKUs, error codes, and proper nouns verbatim.",
    "Output space-separated keywords only. No explanations, quotes, or punctuation.",
    'Example input: "VIP会員の返金期限は何日ですか？" -> VIP member refund return policy cancellation window days',
  ].join(" ");

  return async (query: string): Promise<string> => {
    const trimmed = typeof query === "string" ? query.trim() : "";
    if (!trimmed || trimmed.length < minLength || TRIVIAL_GREETING_RE.test(trimmed)) {
      return trimmed;
    }

    const cacheKey = normalizeKey(trimmed);
    const cached = getCached(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const glossaryTerms = applyGlossary(trimmed);
    const shouldSkipLlm =
      !options.provider || (skipAscii && ASCII_ONLY_RE.test(trimmed));

    if (shouldSkipLlm) {
      const result =
        glossaryTerms.length > 0
          ? mergeUniqueTerms(trimmed, glossaryTerms, true)
          : trimmed;
      setCached(cacheKey, result);
      return result;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await options.provider!.chat({
        model: options.model,
        system: systemPrompt,
        messages: [{ role: "user", content: trimmed }],
        temperature: 0,
        signal: controller.signal,
        customOptions: { noCache: true },
      });
      const expanded = sanitizeExpandedOutput(response.content ?? "");
      const additions = [...glossaryTerms, ...(expanded ? [expanded] : [])];
      const result =
        additions.length > 0
          ? mergeUniqueTerms(trimmed, additions, preserveOriginal)
          : trimmed;
      setCached(cacheKey, result);
      return result;
    } catch {
      // Fail-open: still return glossary terms if any matched, else original query
      return glossaryTerms.length > 0
        ? mergeUniqueTerms(trimmed, glossaryTerms, true)
        : trimmed;
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface CrossLingualPresetOptions extends QueryExpanderOptions {
  /** Memory extraction language policy (default: `"auto"` — user-language summary + bilingual keywords). */
  memoryLanguage?: MemoryExtractLanguage;
}

/**
 * One-line preset returning ready-to-spread `{ knowledge, memory }` config for `new AIClient(...)`
 * combining `createQueryExpander()` with cross-lingual persistent memory settings.
 */
export function createCrossLingualPreset(options: CrossLingualPresetOptions = {}) {
  const expand = createQueryExpander(options);
  return {
    knowledge: {
      enabled: true as const,
      transformQuery: expand,
    },
    memory: {
      enabled: true as const,
      extractLanguage: options.memoryLanguage ?? ("auto" as MemoryExtractLanguage),
      retrieval: {
        transformQuery: expand,
      },
    },
  };
}
