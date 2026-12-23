import { extractTextFromContent } from "../types/message.js";
import type { KnowledgeChunkRecord, ScoredKnowledgeChunk } from "../types/knowledge.js";

const CJK_RE = /[\u4e00-\u9fa5]/;

/**
 * Extracts normalized lexical search terms from a query string, including CJK 2-grams/3-grams.
 */
export function extractKnowledgeQueryTerms(rawQuery: string): string[] {
  const normalized = rawQuery.toLowerCase().trim();
  if (!normalized) {
    return [];
  }

  const rawTerms = normalized
    .split(/[\s,，.。!！?？;；:：、/\\()（）[\]【】{}<>《》"'“”‘’|`~@#$%^&*+=_—-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const termSet = new Set<string>(rawTerms);

  for (const term of rawTerms) {
    if (CJK_RE.test(term)) {
      if (term.length >= 2 && term.length <= 6) {
        termSet.add(term);
      }
      for (let i = 0; i < term.length - 1; i++) {
        termSet.add(term.slice(i, i + 2));
        if (i < term.length - 2) {
          termSet.add(term.slice(i, i + 3));
        }
      }
    }
  }

  return Array.from(termSet);
}

/**
 * Expands short or pronoun-heavy follow-up queries with trailing terms from recent conversation history.
 */
export function expandKnowledgeQuery(
  userQuery: string | unknown,
  history?: Array<{ role: string; content: unknown }>
): string {
  const textQuery = (typeof userQuery === "string" ? userQuery : extractTextFromContent(userQuery)).trim();
  if (!textQuery || !history || history.length === 0) {
    return textQuery;
  }

  const isBrief = textQuery.length <= 30;
  const hasPronoun =
    /(^|\s)(it|this|that|these|those|its|how much|what about|它|这个|那|它们|多少钱|怎么样)(\s|$|[?？,.])|(?:それ|これ|あれ|さっき|いくら)/i.test(
      textQuery
    );

  if (!isBrief && !hasPronoun) {
    return textQuery;
  }

  for (let i = history.length - 1; i >= 0; i--) {
    const prevText = extractTextFromContent(history[i].content).trim();
    if (prevText && prevText !== textQuery) {
      const prevWords = prevText
        .split(/[\s,，.。!！?？;；:：]+/)
        .filter((w) => w.length >= 2)
        .slice(-6);
      if (prevWords.length > 0) {
        return `${textQuery} ${prevWords.join(" ")}`;
      }
      break;
    }
  }

  return textQuery;
}

/**
 * Scores a list of candidate chunks lexically using full-phrase bonuses and term/n-gram frequency.
 */
export function scoreChunksLexically(
  chunks: KnowledgeChunkRecord[],
  rawQuery: string,
  limit: number,
  options?: { fallbackOnNoMatch?: boolean }
): ScoredKnowledgeChunk[] {
  const normalizedQuery = rawQuery.toLowerCase().trim();
  if (!normalizedQuery) {
    return chunks.slice(0, limit).map((chunk) => ({
      ...chunk,
      score: 1,
      matchedBy: ["direct"],
    }));
  }

  const terms = extractKnowledgeQueryTerms(normalizedQuery);
  const scored: ScoredKnowledgeChunk[] = [];

  for (const chunk of chunks) {
    let score = 0;
    const lowerHeading = chunk.heading.toLowerCase();
    const lowerContent = chunk.content.toLowerCase();

    if (lowerHeading.includes(normalizedQuery)) {
      score += 25;
    }
    if (lowerContent.includes(normalizedQuery)) {
      score += 15;
    }

    for (const term of terms) {
      if (term.length === 1) {
        if (lowerHeading.includes(term)) score += 3;
        if (lowerContent.includes(term)) score += 1;
      } else {
        const headingWeight = term.length >= 3 ? 8 : 5;
        if (lowerHeading.includes(term)) score += headingWeight;
        let idx = 0;
        let count = 0;
        while ((idx = lowerContent.indexOf(term, idx)) !== -1 && count < 5) {
          count++;
          score += Math.min(term.length, 3);
          idx += term.length;
        }
      }
    }

    if (score > 0) {
      scored.push({
        ...chunk,
        score,
        matchedBy: ["keyword"],
      });
    }
  }

  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  if (options?.fallbackOnNoMatch) {
    return chunks.slice(0, limit).map((chunk) => ({
      ...chunk,
      score: 0,
      matchedBy: ["direct"],
    }));
  }

  return [];
}

/**
 * Computes a fast, runtime-agnostic deterministic 64-bit hex fingerprint (FNV-1a double hash).
 * Used by pure `ai-session/core` code paths where `node:crypto` is unavailable.
 */
export function hashKnowledgeContent(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Fuses multiple ranked chunk lists via Reciprocal Rank Fusion (RRF, default k=60).
 */
export function fuseChunksRRF(
  lists: ScoredKnowledgeChunk[][],
  limit: number,
  k: number = 60
): ScoredKnowledgeChunk[] {
  const map = new Map<
    string,
    { chunk: KnowledgeChunkRecord; score: number; matchedBy: Set<"fts" | "keyword" | "vector" | "direct"> }
  >();

  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      const key = `${item.pool}\0${item.sourceId}\0${item.docId}\0${item.heading}`;
      const contribution = 1 / (k + rank + 1);
      const existing = map.get(key);
      if (existing) {
        existing.score += contribution;
        for (const m of item.matchedBy) {
          existing.matchedBy.add(m);
        }
      } else {
        map.set(key, {
          chunk: item,
          score: contribution,
          matchedBy: new Set(item.matchedBy),
        });
      }
    }
  }

  return Array.from(map.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => ({
      ...entry.chunk,
      score: entry.score,
      matchedBy: Array.from(entry.matchedBy),
    }));
}

/**
 * Builds a compact TOC outline block from heading records.
 */
export function formatKnowledgeTOC(
  entries: Array<{ sourceId: string; docId: string; heading: string }>,
  title: string = "# Knowledge Base Overview (Sources & Sections)"
): string {
  const map = new Map<string, string[]>();
  for (const entry of entries) {
    const key = `${entry.sourceId} :: ${entry.docId}`;
    const list = map.get(key) ?? [];
    if (!list.includes(entry.heading)) {
      list.push(entry.heading);
    }
    map.set(key, list);
  }

  if (map.size === 0) {
    return "";
  }

  const lines: string[] = [title];
  for (const [key, headings] of map.entries()) {
    const cleanHeadings = headings
      .slice(0, 4)
      .map((h) => {
        const parts = h.split(" > ");
        return parts[parts.length - 1].trim();
      })
      .filter(Boolean);
    lines.push(`- [${key}]: ${cleanHeadings.join(", ")}`);
  }

  return lines.join("\n");
}
