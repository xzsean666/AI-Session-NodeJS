import type { SessionRecallEntry } from "../types/session-recall.js";

export interface SessionRecallListFilter {
  userId: string;
  limit?: number;
  after?: number;
  before?: number;
  excludeSessionIds?: string[];
  channels?: string[];
  excludeChannels?: string[];
  excludeEmpty?: boolean;
}

export interface SessionRecallFtsHit {
  entry: SessionRecallEntry;
  /** Raw lexical/BM25 rank signal (higher = better). */
  rawScore: number;
}

/**
 * Storage contract for the lightweight `SessionRecallService` index.
 * Kept strictly separate from `ai_sessions` so background summary updates
 * never bump `ai_sessions.version` or cause optimistic-lock `ConflictError`s.
 */
export interface ISessionRecallStore {
  readonly hasFTS5: boolean;

  upsert(entry: SessionRecallEntry): void;

  get(userId: string, sessionId: string): SessionRecallEntry | null;

  delete(userId: string, sessionId: string): boolean;

  list(filter: SessionRecallListFilter): SessionRecallEntry[];

  searchFts(
    query: string,
    filter: SessionRecallListFilter,
    limit: number
  ): SessionRecallFtsHit[];

  getStats(): {
    entries: number;
    meaningfulEntries: number;
    llmSummarizedEntries: number;
    hasFTS5: boolean;
  };

  close(): void;
}
