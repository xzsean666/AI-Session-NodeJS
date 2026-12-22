import type { IStorage, ListSessionsOptions } from "./storage.js";
import type { SessionData } from "../types/session.js";
import { ConflictError, InvalidRequestError } from "../types/errors.js";

export interface StorageCacheOptions {
  /**
   * Time to live in milliseconds for cached sessions in memory.
   * Defaults to 10 minutes (600,000ms). 0 disables TTL expiration.
   */
  ttlMs?: number;

  /**
   * Maximum number of session items kept in L1 memory cache. Defaults to 500.
   */
  maxSessions?: number;
}

interface CacheItem {
  session: SessionData;
  expiresAt: number;
}

/**
 * CachedStorage wraps any IStorage (e.g. SQLiteStorage, Redis) with a high-speed L1 in-memory LRU cache.
 * Accelerates multi-turn chat interactions by avoiding repeated disk I/O and JSON deserialization.
 */
export class CachedStorage implements IStorage {
  private readonly underlying: IStorage;
  private readonly memoryCache = new Map<string, CacheItem>();
  private readonly defaultTtlMs: number;
  private readonly maxSessions: number;

  constructor(underlying: IStorage, options: StorageCacheOptions = {}) {
    if (!underlying) {
      throw new InvalidRequestError("CachedStorage requires an underlying IStorage instance");
    }
    this.underlying = underlying;
    this.defaultTtlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxSessions = options.maxSessions ?? 500;

    // Proxy any custom methods/properties on underlying storage (e.g., knowledge base methods on SQLiteStorage)
    return new Proxy(this, {
      get(target: any, prop: string | symbol, receiver: any) {
        if (prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        const underlyingProp = (target.underlying as any)?.[prop];
        if (typeof underlyingProp === "function") {
          return underlyingProp.bind(target.underlying);
        }
        return underlyingProp;
      },
    });
  }

  private getCacheKey(userId: string, sessionId: string): string {
    return `${encodeURIComponent(userId)}\0${encodeURIComponent(sessionId)}`;
  }

  private cloneSession(session: SessionData): SessionData {
    return structuredClone(session);
  }

  private setCacheEntry(key: string, session: SessionData): void {
    if (this.maxSessions <= 0) {
      return;
    }
    const expiresAt = this.defaultTtlMs > 0 ? Date.now() + this.defaultTtlMs : 0;

    if (this.memoryCache.has(key)) {
      this.memoryCache.delete(key);
    } else {
      while (this.memoryCache.size >= this.maxSessions) {
        const oldestKey = this.memoryCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.memoryCache.delete(oldestKey);
      }
    }

    this.memoryCache.set(key, {
      session: this.cloneSession(session),
      expiresAt,
    });
  }

  getUnderlyingStorage(): IStorage {
    return this.underlying;
  }

  /**
   * Clear in-memory L1 cache.
   */
  clearCache(): void {
    this.memoryCache.clear();
  }

  /**
   * Current number of cached sessions in L1 memory.
   */
  get cachedCount(): number {
    return this.memoryCache.size;
  }

  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    // Write to underlying durable store first so failed writes never pollute L1 cache
    await this.underlying.saveSession(session);

    const key = this.getCacheKey(session.userId, session.sessionId);
    this.setCacheEntry(key, session);
  }

  /**
   * Delegates atomic compare-and-swap to the underlying storage when supported,
   * invalidating the L1 entry on `ConflictError` so subsequent reads refresh cleanly.
   */
  async compareAndSwapSession(session: SessionData, expectedVersion?: number): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    const key = this.getCacheKey(session.userId, session.sessionId);
    if (typeof this.underlying.compareAndSwapSession === "function") {
      try {
        await this.underlying.compareAndSwapSession(session, expectedVersion);
      } catch (err) {
        if (err instanceof ConflictError) {
          this.memoryCache.delete(key);
        }
        throw err;
      }
    } else {
      await this.underlying.saveSession(session);
    }

    this.setCacheEntry(key, session);
  }

  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }

    const key = this.getCacheKey(userId, sessionId);
    const item = this.memoryCache.get(key);

    if (item) {
      if (item.expiresAt === 0 || Date.now() <= item.expiresAt) {
        // Refresh LRU position
        this.memoryCache.delete(key);
        this.memoryCache.set(key, item);
        return this.cloneSession(item.session);
      }
      this.memoryCache.delete(key);
    }

    // Cache miss -> read from underlying storage
    const session = await this.underlying.loadSession(userId, sessionId);
    if (session) {
      this.setCacheEntry(key, session);
      return this.cloneSession(session);
    }

    return null;
  }

  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }

    // Persist first so errors (e.g. SessionNotFoundError) never leave phantom entries in L1 cache
    await this.underlying.updateSession(session);

    const key = this.getCacheKey(session.userId, session.sessionId);
    this.setCacheEntry(key, session);
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }

    const deleted = await this.underlying.deleteSession(userId, sessionId);
    const key = this.getCacheKey(userId, sessionId);
    this.memoryCache.delete(key);
    return deleted;
  }

  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    return this.underlying.listSessions(userId, options);
  }

  /**
   * Clear L1 cache and close the underlying storage if it exposes a `close()` method.
   */
  close(): void {
    this.memoryCache.clear();
    if ("close" in this.underlying && typeof (this.underlying as any).close === "function") {
      (this.underlying as any).close();
    }
  }
}
