import type { SessionData } from "../types/session.js";

export interface ListSessionsOptions {
  /**
   * Maximum number of sessions to return.
   */
  limit?: number;
  /**
   * Number of sessions to skip (for pagination).
   */
  offset?: number;
  /**
   * Keyword search filtering across sessionId, systemContext, summary, or messages content.
   */
  search?: string;
  /**
   * Field to sort by. Defaults to 'updatedAt'.
   */
  sortBy?: "updatedAt" | "createdAt";
  /**
   * Sort direction. Defaults to 'desc' (newest first).
   */
  sortOrder?: "asc" | "desc";
}

export interface ListSessionSummariesOptions {
  /**
   * Maximum number of session summaries to return.
   */
  limit?: number;
  /**
   * Number of session summaries to skip (for pagination).
   */
  offset?: number;
  /**
   * Field to sort by. Defaults to 'updatedAt'.
   */
  sortBy?: "updatedAt" | "createdAt";
  /**
   * Sort direction. Defaults to 'desc' (newest first).
   */
  sortOrder?: "asc" | "desc";
  /**
   * Exclude sessions that have zero visible user/assistant messages. Defaults to `false`.
   */
  excludeEmpty?: boolean;
  /**
   * Optional lower bound timestamp (epoch ms on `updatedAt`).
   */
  after?: number;
  /**
   * Optional upper bound timestamp (epoch ms on `updatedAt`).
   */
  before?: number;
}

export interface SessionSummaryData {
  userId: string;
  sessionId: string;
  summary?: string;
  metadata?: Record<string, unknown>;
  messageCount: number;
  visibleMessageCount: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Storage interface for persisting and managing AI session data.
 * All operations are scoped by userId for isolation.
 */
export interface IStorage {
  /**
   * Save a new session or overwrite an existing session.
   */
  saveSession(session: SessionData): Promise<void>;

  /**
   * Load session data by userId and sessionId.
   * Returns null if session is not found.
   */
  loadSession(userId: string, sessionId: string): Promise<SessionData | null>;

  /**
   * Update an existing session.
   * Throws SessionNotFoundError or StorageError if update fails.
   */
  updateSession(session: SessionData): Promise<void>;

  /**
   * Delete a session by userId and sessionId.
   * Returns true if deleted, false if session did not exist.
   */
  deleteSession(userId: string, sessionId: string): Promise<boolean>;

  /**
   * List sessions belonging to a specific userId with optional filtering and pagination.
   */
  listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]>;

  /**
   * Optional lightweight summary listing that avoids hydrating full message histories.
   */
  listSessionSummaries?(
    userId: string,
    options?: ListSessionSummariesOptions
  ): Promise<SessionSummaryData[]>;

  /**
   * Optional atomic compare-and-swap save for optimistic concurrency control.
   * Writes `session` only if the currently persisted version equals `expectedVersion ?? 0`.
   * Throws `ConflictError` if another writer has updated the session concurrently.
   */
  compareAndSwapSession?(session: SessionData, expectedVersion?: number): Promise<void>;
}
