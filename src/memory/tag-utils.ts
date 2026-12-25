import { InvalidRequestError } from "../types/errors.js";
import {
  DEFAULT_MEMORY_DEFAULTS,
  type MemoryScopeType,
  type ParsedScopedTag,
  type ResolvedSessionTags,
} from "../types/memory.js";

const VALID_SEGMENT_RE = /^[\p{L}\p{N}_.-]+$/u;
const SHARED_SCOPE_TYPES = new Set<MemoryScopeType>(["shared", "org", "project", "team"]);
const ALL_SCOPE_TYPES = new Set<MemoryScopeType>(["user", "shared", "org", "project", "team"]);

const STOPWORDS = new Set<string>([
  // English stopwords
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "at", "by",
  "for", "with", "about", "against", "between", "into", "through", "during", "before",
  "after", "above", "below", "to", "from", "up", "down", "in", "out", "on", "off",
  "over", "under", "again", "further", "once", "here", "there", "where", "why", "how",
  "all", "any", "both", "each", "few", "more", "most", "other", "some", "such", "no",
  "nor", "not", "only", "own", "same", "so", "than", "too", "very", "can", "will",
  "just", "should", "now", "is", "am", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "of", "as", "this", "that", "these",
  "those", "it", "its", "he", "she", "they", "them", "we", "our", "you", "your", "me", "my",
  // Chinese common stopwords
  "的", "了", "和", "是", "就", "都", "而", "及", "与", "着", "或", "一个", "没有",
  "我们", "你们", "他们", "它们", "这个", "那个", "这些", "那些", "因为", "所以",
  "如果", "但是", "还是", "而且", "然后", "不过", "可以", "已经", "正在", "什么",
  "怎么", "为什么", "一下", "一点", "一些", "非常", "真的", "觉得", "可能", "应该",
  "需要", "知道", "告诉", "请问", "谢谢", "你好", "您好", "好的", "收到", "明白",
  "嗯嗯", "哈哈", "哦哦", "啊啊",
  // Japanese common stopwords
  "です", "ます", "した", "する", "いる", "ある", "これ", "それ", "あれ", "この",
  "その", "あの", "ここ", "そこ", "こと", "もの", "ため", "から", "まで", "より",
  "でも", "また", "とても", "ない", "ください", "お願いします", "ありがとう",
]);

/**
 * Normalizes and validates a single tag name segment (or scope ID segment).
 * Rejects path traversal, whitespace, quotes, colons, and control characters.
 */
export function normalizeTagName(raw: string, label: string = "tag"): string {
  if (typeof raw !== "string") {
    throw new InvalidRequestError(`Invalid ${label}: expected string`);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new InvalidRequestError(`Invalid ${label}: must not be empty`);
  }
  if (normalized.length > 64) {
    throw new InvalidRequestError(`Invalid ${label} "${normalized}": exceeds 64 characters`);
  }
  if (normalized === "." || normalized === ".." || normalized.includes("..")) {
    throw new InvalidRequestError(`Invalid ${label} "${normalized}": path traversal not allowed`);
  }
  if (!VALID_SEGMENT_RE.test(normalized)) {
    throw new InvalidRequestError(
      `Invalid ${label} "${normalized}": contains disallowed characters`
    );
  }
  return normalized;
}

/**
 * Parses a raw tag string into a scoped descriptor bound to `currentUserId`.
 *
 * Supported forms:
 * - Bare tag: `"coding"` -> `{ scope: "user:<currentUserId>", tag: "coding", isShared: false }`
 * - Private explicit: `"user:<currentUserId>:coding"` (rejects other user IDs)
 * - Global shared: `"shared:company-sop"`
 * - Entity shared: `"org:<id>:<tag>"`, `"project:<id>:<tag>"`, `"team:<id>:<tag>"`
 */
export function parseScopedTag(rawTag: string, currentUserId: string): ParsedScopedTag {
  if (typeof rawTag !== "string" || rawTag.trim().length === 0) {
    throw new InvalidRequestError("Tag must be a non-empty string");
  }
  if (typeof currentUserId !== "string" || currentUserId.trim().length === 0) {
    throw new InvalidRequestError("currentUserId must be a non-empty string when resolving tags");
  }

  const trimmed = rawTag.trim();
  const normalizedUserId = normalizeTagName(currentUserId, "userId");

  if (!trimmed.includes(":")) {
    const tag = normalizeTagName(trimmed, "tag");
    return {
      raw: trimmed,
      scope: `user:${normalizedUserId}`,
      scopeType: "user",
      scopeId: normalizedUserId,
      tag,
      isShared: false,
    };
  }

  const parts = trimmed.split(":");
  const prefix = parts[0].trim().toLowerCase() as MemoryScopeType;

  if (!ALL_SCOPE_TYPES.has(prefix)) {
    throw new InvalidRequestError(
      `Invalid tag scope prefix "${parts[0]}" in "${trimmed}". Expected user, shared, org, project, or team.`
    );
  }

  if (prefix === "shared") {
    if (parts.length !== 2) {
      throw new InvalidRequestError(
        `Invalid shared tag "${trimmed}". Expected format: shared:<tag>`
      );
    }
    const tag = normalizeTagName(parts[1], "tag");
    return {
      raw: trimmed,
      scope: "shared",
      scopeType: "shared",
      tag,
      isShared: true,
    };
  }

  if (parts.length !== 3) {
    throw new InvalidRequestError(
      `Invalid scoped tag "${trimmed}". Expected format: ${prefix}:<id>:<tag>`
    );
  }

  const scopeId = normalizeTagName(parts[1], `${prefix} id`);
  const tag = normalizeTagName(parts[2], "tag");

  if (prefix === "user" && scopeId !== normalizedUserId) {
    throw new InvalidRequestError(
      `Cross-tenant tag access denied: user "${normalizedUserId}" cannot access "${trimmed}"`
    );
  }

  return {
    raw: trimmed,
    scope: `${prefix}:${scopeId}`,
    scopeType: prefix,
    scopeId,
    tag,
    isShared: SHARED_SCOPE_TYPES.has(prefix),
  };
}

/**
 * Formats a canonical scope + tag pair back into its explicit scoped string form.
 */
export function formatScopedTag(scope: string, tag: string): string {
  return `${scope}:${tag}`;
}

/**
 * Deduplicates parsed tags by canonical `(scope, tag)`.
 */
function deduplicateTags(tags: ParsedScopedTag[]): ParsedScopedTag[] {
  const seen = new Set<string>();
  const result: ParsedScopedTag[] = [];
  for (const t of tags) {
    const key = `${t.scope}\0${t.tag}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(t);
    }
  }
  return result;
}

/**
 * Resolves and validates session `readTags` and `writeTags` with tenant isolation
 * and `allowSharedWrite` enforcement (default: false).
 */
export function resolveSessionTags(
  currentUserId: string,
  options: {
    tags?: string[];
    readTags?: string[];
    writeTags?: string[];
    defaultTags?: string[];
    allowSharedWrite?: boolean;
    maxTags?: number;
  }
): ResolvedSessionTags {
  const maxTags = options.maxTags ?? DEFAULT_MEMORY_DEFAULTS.maxTagsPerSession;
  const allowSharedWrite = options.allowSharedWrite ?? DEFAULT_MEMORY_DEFAULTS.allowSharedWrite;

  const baseTags = options.tags ?? options.defaultTags ?? ["default"];
  const rawRead = options.readTags ?? baseTags;
  const rawWrite = options.writeTags ?? baseTags;

  if (!Array.isArray(rawRead) || !Array.isArray(rawWrite)) {
    throw new InvalidRequestError("Memory tags must be arrays of strings");
  }

  const readTags = deduplicateTags(rawRead.map((t) => parseScopedTag(t, currentUserId)));
  const writeTags = deduplicateTags(rawWrite.map((t) => parseScopedTag(t, currentUserId)));

  if (readTags.length > maxTags) {
    throw new InvalidRequestError(
      `Too many read tags (${readTags.length}); maximum allowed is ${maxTags}`
    );
  }
  if (writeTags.length > maxTags) {
    throw new InvalidRequestError(
      `Too many write tags (${writeTags.length}); maximum allowed is ${maxTags}`
    );
  }

  if (!allowSharedWrite) {
    const forbidden = writeTags.find((t) => t.isShared);
    if (forbidden) {
      throw new InvalidRequestError(
        `Writing to shared memory tag "${forbidden.raw}" is denied (allowSharedWrite is false)`
      );
    }
  }

  return { readTags, writeTags };
}

/**
 * Strips leading/trailing punctuation and symbols while preserving internal underscores, hyphens, and dots
 * (so identifiers like `ERR_SQLITE_BUSY`, `SKU-9021`, `node.sqlite` stay intact).
 */
function cleanKeywordToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/**
 * Normalizes a list of keywords: strips punctuation, removes EN/ZH stopwords,
 * enforces length bounds, deduplicates, and caps total count.
 */
export function normalizeKeywords(
  keywords: string[],
  options?: {
    minLength?: number;
    maxLength?: number;
    maxCount?: number;
  }
): string[] {
  if (!Array.isArray(keywords) || keywords.length === 0) {
    return [];
  }

  const minLength = options?.minLength ?? DEFAULT_MEMORY_DEFAULTS.minKeywordLength;
  const maxLength = options?.maxLength ?? DEFAULT_MEMORY_DEFAULTS.maxKeywordLength;
  const maxCount = options?.maxCount ?? DEFAULT_MEMORY_DEFAULTS.maxKeywordsPerMemory;

  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of keywords) {
    if (typeof item !== "string") continue;
    const cleaned = cleanKeywordToken(item);
    if (!cleaned) continue;
    if (cleaned.length < minLength || cleaned.length > maxLength) continue;
    if (STOPWORDS.has(cleaned)) continue;
    // Skip pure punctuation/digits of length 1 (already covered by minLength=2)
    if (seen.has(cleaned)) continue;

    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= maxCount) {
      break;
    }
  }

  return result;
}

const HAN_RUN_RE = /[\u4e00-\u9fa5]+/g;
const KATAKANA_RUN_RE = /[\u30a0-\u30ff]+/g;
// High-frequency single-char Chinese/Japanese particles/connectors that separate content phrases
// inside long unspaced Han runs (splitting prevents noisy cross-boundary n-grams and starvation).
const HAN_SEPARATOR_RE = /[的了和与或在是把被让给到要会能就都也不只很之着过吗呢吧啊呀]+/g;

function collectRunNgrams(
  runs: string[] | null,
  maxLength: number,
  splitHanParticles: boolean
): { primary: string[]; secondary: string[] } {
  const primary: string[] = [];
  const secondary: string[] = [];
  if (!runs) return { primary, secondary };

  const expanded: string[] = [];
  for (const run of runs) {
    if (splitHanParticles && run.length > 4) {
      const parts = run.split(HAN_SEPARATOR_RE).filter((p) => p.length >= 2);
      if (parts.length > 0) {
        expanded.push(...parts);
        continue;
      }
    }
    expanded.push(run);
  }

  for (const run of expanded) {
    if (run.length >= 2 && run.length <= maxLength && !STOPWORDS.has(run)) {
      primary.push(run);
    }
    for (let i = 0; i <= run.length - 2; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOPWORDS.has(bi)) {
        primary.push(bi);
      }
      if (i <= run.length - 3) {
        const tri = run.slice(i, i + 3);
        if (!STOPWORDS.has(tri)) {
          secondary.push(tri);
        }
      }
    }
  }
  return { primary, secondary };
}

/**
 * Extracts normalized search keywords (including Han/Katakana runs, 2-grams/3-grams, and technical identifiers)
 * from a natural-language query string. Uses round-robin allocation across clauses/tokens so long
 * multi-clause CJK queries never starve keywords from later clauses.
 */
export function extractQueryKeywords(
  query: string,
  options?: {
    minLength?: number;
    maxLength?: number;
    maxCount?: number;
  }
): string[] {
  if (typeof query !== "string" || query.trim().length === 0) {
    return [];
  }

  const maxCount = options?.maxCount ?? 24;
  const minLength = options?.minLength ?? DEFAULT_MEMORY_DEFAULTS.minKeywordLength;
  const maxLength = options?.maxLength ?? DEFAULT_MEMORY_DEFAULTS.maxKeywordLength;

  const rawTokens = query
    .split(/[\s,，.。!！?？;；:：、/\\()（）[\]【】{}<>《》"'“”‘’|`~@#$%^&*+=]+/)
    .map((t) => cleanKeywordToken(t))
    .filter((t) => t.length > 0);

  // Build ordered per-phrase buckets so every phrase gets fair representation before budget truncation.
  const primaryBuckets: string[][] = [];
  const secondaryBuckets: string[][] = [];
  const pushBucket = (target: string[][], items: string[]) => {
    if (items.length > 0) target.push(items);
  };
  for (const tok of rawTokens) {
    const hanRuns = tok.match(HAN_RUN_RE);
    const kataRuns = tok.match(KATAKANA_RUN_RE);
    if (!hanRuns && !kataRuns) {
      if (tok.length >= minLength && tok.length <= maxLength && !STOPWORDS.has(tok)) {
        pushBucket(primaryBuckets, [tok]);
      }
      continue;
    }
    if (tok.length >= minLength && tok.length <= maxLength && !STOPWORDS.has(tok) && !hanRuns) {
      pushBucket(primaryBuckets, [tok]);
    }

    // Split Han runs on common single-char particles into independent phrase buckets
    // so later nouns (e.g. 餐厅 / 座位) are never starved by earlier long clauses.
    if (hanRuns) {
      for (const run of hanRuns) {
        const parts = run.length > 4 ? run.split(HAN_SEPARATOR_RE).filter((p) => p.length >= 2) : [run];
        const phrases = parts.length > 0 ? parts : [run];
        for (const phrase of phrases) {
          const { primary, secondary } = collectRunNgrams([phrase], maxLength, false);
          pushBucket(primaryBuckets, primary);
          pushBucket(secondaryBuckets, secondary);
        }
      }
    }
    if (kataRuns) {
      const { primary, secondary } = collectRunNgrams(kataRuns, maxLength, false);
      pushBucket(primaryBuckets, primary);
      pushBucket(secondaryBuckets, secondary);
    }
  }

  // Round-robin interleave across buckets, deduplicating along the way.
  // First pass emits 2-grams/full-runs from every clause; second pass adds 3-grams if budget remains.
  const candidates: string[] = [];
  const seen = new Set<string>();
  const drainRoundRobin = (buckets: string[][]) => {
    const maxLen = buckets.reduce((acc, b) => Math.max(acc, b.length), 0);
    for (let i = 0; i < maxLen && seen.size < maxCount * 2; i++) {
      for (const bucket of buckets) {
        if (i >= bucket.length) continue;
        const tok = bucket[i];
        if (!seen.has(tok)) {
          seen.add(tok);
          candidates.push(tok);
        }
      }
    }
  };
  drainRoundRobin(primaryBuckets);
  drainRoundRobin(secondaryBuckets);

  return normalizeKeywords(candidates, { minLength, maxLength, maxCount });
}

/**
 * Checks whether a keyword token is a stopword.
 */
export function isStopword(word: string): boolean {
  return STOPWORDS.has(word.trim().toLowerCase());
}

/**
 * Computes Jaccard similarity between two keyword arrays.
 */
export function computeKeywordJaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a.map((k) => k.toLowerCase()));
  const setB = new Set(b.map((k) => k.toLowerCase()));
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes character 2-gram overlap coefficient (Dice) for deduplicating near-identical summaries.
 */
export function computeTextBigramOverlap(a: string, b: string): number {
  const normA = a.trim().toLowerCase().replace(/\s+/g, "");
  const normB = b.trim().toLowerCase().replace(/\s+/g, "");
  if (!normA && !normB) return 1;
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (normA.length < 2 || normB.length < 2) {
    return normA === normB ? 1 : 0;
  }

  const gramsA = new Set<string>();
  for (let i = 0; i <= normA.length - 2; i++) {
    gramsA.add(normA.slice(i, i + 2));
  }
  const gramsB = new Set<string>();
  for (let i = 0; i <= normB.length - 2; i++) {
    gramsB.add(normB.slice(i, i + 2));
  }

  let intersection = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) intersection++;
  }
  return (2 * intersection) / (gramsA.size + gramsB.size);
}
