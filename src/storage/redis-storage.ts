import type { IStorage, ListSessionsOptions } from "./storage.js";
import type { SessionData } from "../types/session.js";
import { InvalidRequestError, SessionNotFoundError } from "../types/errors.js";

/**
 * Minimal duck-typed Redis client interface compatible with both `ioredis` and `node-redis` (v4+).
 */
export interface RedisLikeClient {
  isOpen?: boolean;
  isReady?: boolean;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: any[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  exists?(...keys: string[]): Promise<number>;
  sAdd?(key: string, member: string): Promise<number>;
  sadd?(key: string, member: string): Promise<number>;
  sRem?(key: string, member: string): Promise<number>;
  srem?(key: string, member: string): Promise<number>;
  sMembers?(key: string): Promise<string[]>;
  smembers?(key: string): Promise<string[]>;
  mGet?(keys: string[]): Promise<Array<string | null>>;
  mget?(...keys: string[]): Promise<Array<string | null>>;
}

export type RedisClientFlavor = "auto" | "ioredis" | "node-redis";

export interface RedisStorageOptions {
  /** Key prefix for all stored sessions. Defaults to `"ai-session"`. */
  prefix?: string;
  /** Optional TTL in seconds applied to session keys on save/update (0 or omitted = no expiry). */
  ttlSeconds?: number;
  /**
   * Client `SET` argument flavor for TTL expiry:
   * - `"auto"` (default): uses `node-redis` v4+ `{ EX }` when `isOpen`/`isReady` is defined, otherwise `ioredis` `"EX", ttl`.
   * - `"node-redis"`: always calls `set(key, value, { EX: ttl })`.
   * - `"ioredis"`: always calls `set(key, value, "EX", ttl)`.
   */
  flavor?: RedisClientFlavor;
}

/**
 * Zero-dependency Redis storage adapter implementing `IStorage`.
 * Uses a per-user Redis Set index instead of `KEYS` scans so `listSessions()` stays safe in production.
 */
export class RedisStorage implements IStorage {
  private readonly client: RedisLikeClient;
  private readonly prefix: string;
  private readonly ttlSeconds: number;
  private readonly flavor: RedisClientFlavor;

  constructor(client: RedisLikeClient, options: RedisStorageOptions = {}) {
    if (!client) {
      throw new InvalidRequestError("RedisStorage requires a Redis client instance");
    }
    this.client = client;
    this.prefix = (options.prefix ?? "ai-session").replace(/:+$/, "");
    this.ttlSeconds = options.ttlSeconds && options.ttlSeconds > 0 ? Math.floor(options.ttlSeconds) : 0;
    this.flavor = options.flavor ?? "auto";
  }

  private sessionKey(userId: string, sessionId: string): string {
    return `${this.prefix}:s:${encodeURIComponent(userId)}:${encodeURIComponent(sessionId)}`;
  }

  private userIndexKey(userId: string): string {
    return `${this.prefix}:u:${encodeURIComponent(userId)}`;
  }

  private async addToIndex(userId: string, sessionId: string): Promise<void> {
    const idxKey = this.userIndexKey(userId);
    if (typeof this.client.sAdd === "function") {
      await this.client.sAdd(idxKey, sessionId);
    } else if (typeof this.client.sadd === "function") {
      await this.client.sadd(idxKey, sessionId);
    }
  }

  private async removeFromIndex(userId: string, sessionId: string): Promise<void> {
    const idxKey = this.userIndexKey(userId);
    if (typeof this.client.sRem === "function") {
      await this.client.sRem(idxKey, sessionId);
    } else if (typeof this.client.srem === "function") {
      await this.client.srem(idxKey, sessionId);
    }
  }

  private async getIndexMembers(userId: string): Promise<string[]> {
    const idxKey = this.userIndexKey(userId);
    if (typeof this.client.sMembers === "function") {
      return this.client.sMembers(idxKey);
    }
    if (typeof this.client.smembers === "function") {
      return this.client.smembers(idxKey);
    }
    return [];
  }

  private usesNodeRedisOptions(): boolean {
    if (this.flavor === "node-redis") return true;
    if (this.flavor === "ioredis") return false;
    return this.client.isOpen !== undefined || this.client.isReady !== undefined;
  }

  private async setValue(key: string, payload: string): Promise<void> {
    if (this.ttlSeconds > 0) {
      if (this.usesNodeRedisOptions()) {
        await this.client.set(key, payload, { EX: this.ttlSeconds });
      } else {
        await this.client.set(key, payload, "EX", this.ttlSeconds);
      }
    } else {
      await this.client.set(key, payload);
    }
  }

  async saveSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    await this.setValue(
      this.sessionKey(session.userId, session.sessionId),
      JSON.stringify(session)
    );
    await this.addToIndex(session.userId, session.sessionId);
  }

  async loadSession(userId: string, sessionId: string): Promise<SessionData | null> {
    if (!userId || !sessionId) {
      return null;
    }
    const raw = await this.client.get(this.sessionKey(userId, sessionId));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as SessionData;
  }

  async updateSession(session: SessionData): Promise<void> {
    if (!session || !session.userId || !session.sessionId) {
      throw new InvalidRequestError("Session must contain valid userId and sessionId");
    }
    const key = this.sessionKey(session.userId, session.sessionId);
    const exists =
      typeof this.client.exists === "function"
        ? (await this.client.exists(key)) > 0
        : (await this.client.get(key)) !== null;
    if (!exists) {
      throw new SessionNotFoundError(session.userId, session.sessionId);
    }
    await this.setValue(key, JSON.stringify(session));
    await this.addToIndex(session.userId, session.sessionId);
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!userId || !sessionId) {
      return false;
    }
    const deleted = await this.client.del(this.sessionKey(userId, sessionId));
    await this.removeFromIndex(userId, sessionId);
    return deleted > 0;
  }

  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    if (!userId) {
      return [];
    }
    const sessionIds = await this.getIndexMembers(userId);
    if (sessionIds.length === 0) {
      return [];
    }

    const keys = sessionIds.map((id) => this.sessionKey(userId, id));
    let rawValues: Array<string | null>;
    if (typeof this.client.mGet === "function") {
      rawValues = await this.client.mGet(keys);
    } else if (typeof this.client.mget === "function") {
      rawValues = await this.client.mget(...keys);
    } else {
      rawValues = await Promise.all(keys.map((k) => this.client.get(k)));
    }

    const searchLower = options?.search?.toLowerCase();
    let results: SessionData[] = [];

    for (let i = 0; i < rawValues.length; i++) {
      const raw = rawValues[i];
      if (!raw) {
        // Lazily prune expired/deleted members from the per-user Set index
        await this.removeFromIndex(userId, sessionIds[i]).catch(() => {});
        continue;
      }
      const session = JSON.parse(raw) as SessionData;
      if (searchLower) {
        const matchId = session.sessionId.toLowerCase().includes(searchLower);
        const matchSummary = session.summary?.toLowerCase().includes(searchLower);
        const matchSystem = session.systemContext?.toLowerCase().includes(searchLower);
        const matchMsg = session.messages.some((m) =>
          typeof m.content === "string" ? m.content.toLowerCase().includes(searchLower) : false
        );
        if (!matchId && !matchSummary && !matchSystem && !matchMsg) {
          continue;
        }
      }
      results.push(session);
    }

    const sortBy = options?.sortBy ?? "updatedAt";
    const sortOrder = options?.sortOrder ?? "desc";
    results.sort((a, b) => {
      const valA = a[sortBy] ?? 0;
      const valB = b[sortBy] ?? 0;
      return sortOrder === "asc" ? valA - valB : valB - valA;
    });

    const offset = options?.offset ?? 0;
    if (offset > 0) {
      results = results.slice(offset);
    }
    if (options?.limit !== undefined && options.limit >= 0) {
      results = results.slice(0, options.limit);
    }

    return results;
  }
}
