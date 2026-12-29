import type { SessionRecallEntry } from "../types/session-recall.js";
import type {
  ISessionRecallStore,
  SessionRecallFtsHit,
  SessionRecallListFilter,
} from "./session-recall-store-interface.js";
import { extractRecallTokens } from "../session/session-recall-utils.js";

function makeKey(userId: string, sessionId: string): string {
  return `${userId}\0${sessionId}`;
}

function matchesFilter(entry: SessionRecallEntry, filter: SessionRecallListFilter): boolean {
  if (entry.userId !== filter.userId) return false;
  if (filter.excludeEmpty !== false && !entry.meaningful) return false;
  if (filter.excludeSessionIds?.includes(entry.sessionId)) return false;
  if (filter.after !== undefined && entry.updatedAt < filter.after) return false;
  if (filter.before !== undefined && entry.updatedAt > filter.before) return false;
  if (filter.channels && filter.channels.length > 0) {
    if (!entry.channel || !filter.channels.includes(entry.channel)) return false;
  }
  if (filter.excludeChannels && filter.excludeChannels.length > 0) {
    if (entry.channel && filter.excludeChannels.includes(entry.channel)) return false;
  }
  return true;
}

/**
 * Pure runtime-agnostic in-memory `ISessionRecallStore` (`ai-session/core`).
 */
export class InMemorySessionRecallStore implements ISessionRecallStore {
  public readonly hasFTS5 = false;
  private readonly entries = new Map<string, SessionRecallEntry>();

  upsert(entry: SessionRecallEntry): void {
    this.entries.set(makeKey(entry.userId, entry.sessionId), {
      ...entry,
      keywords: [...entry.keywords],
    });
  }

  get(userId: string, sessionId: string): SessionRecallEntry | null {
    const found = this.entries.get(makeKey(userId, sessionId));
    return found ? { ...found, keywords: [...found.keywords] } : null;
  }

  delete(userId: string, sessionId: string): boolean {
    return this.entries.delete(makeKey(userId, sessionId));
  }

  list(filter: SessionRecallListFilter): SessionRecallEntry[] {
    const matched: SessionRecallEntry[] = [];
    for (const entry of this.entries.values()) {
      if (matchesFilter(entry, filter)) {
        matched.push({ ...entry, keywords: [...entry.keywords] });
      }
    }
    matched.sort((a, b) => b.updatedAt - a.updatedAt);
    const limit = filter.limit !== undefined ? Math.max(0, filter.limit) : matched.length;
    return matched.slice(0, limit);
  }

  searchFts(
    query: string,
    filter: SessionRecallListFilter,
    limit: number
  ): SessionRecallFtsHit[] {
    const tokens = extractRecallTokens(query);
    if (tokens.length === 0) return [];
    const hits: SessionRecallFtsHit[] = [];

    for (const entry of this.entries.values()) {
      if (!matchesFilter(entry, filter)) continue;
      const titleLower = entry.title.toLowerCase();
      const summaryLower = entry.summary.toLowerCase();
      const kwLower = entry.keywords.join(" ").toLowerCase();
      const bodyLower = entry.searchText.toLowerCase();

      let score = 0;
      for (const tok of tokens) {
        if (titleLower.includes(tok)) score += 3;
        if (summaryLower.includes(tok)) score += 2.5;
        if (kwLower.includes(tok)) score += 2.5;
        if (bodyLower.includes(tok)) score += 1;
      }
      if (score > 0) {
        hits.push({
          entry: { ...entry, keywords: [...entry.keywords] },
          rawScore: score,
        });
      }
    }

    hits.sort((a, b) => b.rawScore - a.rawScore || b.entry.updatedAt - a.entry.updatedAt);
    return hits.slice(0, Math.max(0, limit));
  }

  getStats() {
    let meaningfulEntries = 0;
    let llmSummarizedEntries = 0;
    for (const e of this.entries.values()) {
      if (e.meaningful) meaningfulEntries += 1;
      if (e.summarySource === "llm") llmSummarizedEntries += 1;
    }
    return {
      entries: this.entries.size,
      meaningfulEntries,
      llmSummarizedEntries,
      hasFTS5: false,
    };
  }

  close(): void {
    // no-op
  }
}
