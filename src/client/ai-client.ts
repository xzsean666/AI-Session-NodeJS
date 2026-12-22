import type { IStorage, ListSessionsOptions } from "../storage/storage.js";
import { MemoryStorage } from "../storage/memory-storage.js";
import { SQLiteStorage } from "../storage/sqlite-storage.js";
import { CachedStorage, type StorageCacheOptions } from "../storage/cached-storage.js";
import type { IProvider } from "../provider/provider.js";
import type { ProviderConfig, ReasoningSetting } from "../types/provider.js";
import { ProviderManager } from "../provider/provider-manager.js";
import { LoadBalancedProvider, type LoadBalancedProviderOptions } from "../provider/load-balanced-provider.js";
import { CachedProvider, ResponseCache, type ResponseCacheOptions } from "../cache/response-cache.js";
import { Session, type SessionContextBuilder } from "../session/session.js";
import { ContextManager, type ContextManagerOptions } from "../context/context-manager.js";
import type { SessionOptions, SessionData } from "../types/session.js";
import type { MemoryConfig } from "../types/memory.js";
import type { IMemoryStorage } from "../storage/memory-storage-interface.js";
import { SQLiteMemoryStorage } from "../storage/sqlite-memory-store.js";
import { InMemoryMemoryStorage } from "../storage/memory-store-inmemory.js";
import { MemoryManager } from "../memory/memory-manager.js";
import { InvalidRequestError } from "../types/errors.js";

export interface AIClientOptions {
  provider: ProviderConfig | LoadBalancedProviderOptions | IProvider;
  storage?: IStorage;
  /**
   * Path to SQLite database if using default SQLite storage. Defaults to './data/ai-session.db'.
   */
  dbPath?: string;
  /**
   * Enable or configure response-level caching. Set true to use default 5min TTL in-memory LRU cache.
   */
  cache?: boolean | ResponseCacheOptions | ResponseCache;
  /**
   * Enable or configure L1 in-memory session cache for storage. Defaults to false.
   */
  storageCache?: boolean | StorageCacheOptions;
  contextBuilder?: SessionContextBuilder;
  contextOptions?: ContextManagerOptions;
  /**
   * Enable session affinity / session pinning globally across load-balanced endpoints.
   */
  sessionAffinity?: boolean;
  /**
   * Maximum number of pinned session mappings to retain in memory to prevent leaks.
   */
  maxPinnedSessions?: number;
  /**
   * Default reasoning/thinking mode for all sessions created by this client.
   * Example: `reasoning: false` disables thinking globally; override per session or per call.
   */
  reasoning?: ReasoningSetting;
  /**
   * Enable or configure global persistent cross-session memory.
   * By default shares the same `node:sqlite` connection as `SQLiteStorage` (`./data/ai-session.db`).
   */
  memory?: boolean | MemoryConfig;
}

/**
 * AIClient is the primary entry point for configuring providers, storage, context management, and creating sessions.
 */
export class AIClient {
  private readonly provider: IProvider;
  private readonly storage: IStorage;
  private readonly contextBuilder: SessionContextBuilder;
  private readonly memoryConfig?: MemoryConfig;
  private readonly defaultReasoning?: ReasoningSetting;
  private memoryManager?: MemoryManager;
  private ownsMemoryStorage = false;

  constructor(options: AIClientOptions) {
    if (!options || !options.provider) {
      throw new InvalidRequestError("AIClient requires a provider configuration or IProvider instance");
    }

    let rawProvider: IProvider;

    if ("chat" in options.provider && typeof options.provider.chat === "function") {
      rawProvider = options.provider;
    } else {
      const cfg = options.provider as ProviderConfig;
      const isLoadBalanced =
        (cfg.endpoints && cfg.endpoints.length > 0) ||
        (cfg.targets && cfg.targets.length > 0) ||
        (cfg.baseUrls && cfg.baseUrls.length > 1) ||
        (cfg.apiKeys && cfg.apiKeys.length > 1) ||
        Boolean(cfg.loadBalance) ||
        Boolean(options.sessionAffinity);

      if (isLoadBalanced) {
        rawProvider = new LoadBalancedProvider({
          ...cfg,
          strategy: cfg.loadBalance?.strategy,
          cooldownMs: cfg.loadBalance?.cooldownMs,
          maxRetries: cfg.loadBalance?.maxRetries,
          sessionAffinity:
            options.sessionAffinity ??
            cfg.loadBalance?.sessionAffinity ??
            cfg.loadBalance?.pinSession,
          repinOnFailover: cfg.loadBalance?.repinOnFailover,
          maxPinnedSessions: options.maxPinnedSessions ?? cfg.loadBalance?.maxPinnedSessions,
        });
      } else {
        rawProvider = ProviderManager.createProvider(cfg);
      }
    }

    // Apply response-level caching if configured
    if (options.cache) {
      if (options.cache === true) {
        this.provider = new CachedProvider(rawProvider);
      } else {
        this.provider = new CachedProvider(rawProvider, options.cache);
      }
    } else {
      this.provider = rawProvider;
    }

    let baseStorage: IStorage;
    if (options.storage) {
      baseStorage = options.storage;
    } else {
      try {
        baseStorage = new SQLiteStorage({ dbPath: options.dbPath ?? "./data/ai-session.db" });
      } catch {
        // Fallback to MemoryStorage when running in environments without filesystem/node:sqlite (e.g. Cloudflare Worker)
        baseStorage = new MemoryStorage();
      }
    }

    // Apply storage L1 caching if configured
    if (options.storageCache) {
      const storageOpts = typeof options.storageCache === "object" ? options.storageCache : undefined;
      this.storage = new CachedStorage(baseStorage, storageOpts);
    } else {
      this.storage = baseStorage;
    }

    this.defaultReasoning = options.reasoning;
    this.contextBuilder =
      options.contextBuilder ?? new ContextManager(options.contextOptions);

    if (options.memory) {
      this.memoryConfig = options.memory === true ? { enabled: true } : options.memory;
      if (this.memoryConfig.enabled !== false) {
        this.memoryManager = this.createMemoryManager(this.memoryConfig);
      }
    }
  }

  private resolveSQLiteStorage(): SQLiteStorage | undefined {
    let cur: any = this.storage;
    while (cur) {
      if (cur instanceof SQLiteStorage) {
        return cur;
      }
      if (typeof cur.getUnderlyingStorage === "function") {
        cur = cur.getUnderlyingStorage();
      } else {
        break;
      }
    }
    return undefined;
  }

  private createMemoryManager(config: MemoryConfig): MemoryManager {
    let memStorage: IMemoryStorage;

    if (config.storage) {
      memStorage = config.storage;
      this.ownsMemoryStorage = false;
    } else if (config.memoryDbPath) {
      try {
        memStorage = new SQLiteMemoryStorage({ dbPath: config.memoryDbPath, ownsConnection: true });
        this.ownsMemoryStorage = true;
      } catch {
        memStorage = new InMemoryMemoryStorage();
        this.ownsMemoryStorage = true;
      }
    } else {
      const sqlite = this.resolveSQLiteStorage();
      if (sqlite && typeof sqlite.getRawDatabase === "function") {
        try {
          memStorage = new SQLiteMemoryStorage({
            db: sqlite.getRawDatabase(),
            ownsConnection: false,
          });
          this.ownsMemoryStorage = false;
        } catch {
          memStorage = new InMemoryMemoryStorage();
          this.ownsMemoryStorage = true;
        }
      } else {
        memStorage = new InMemoryMemoryStorage();
        this.ownsMemoryStorage = true;
      }
    }

    return new MemoryManager(memStorage, config);
  }

  /**
   * Access the shared `MemoryManager` instance (lazily initialized on first access).
   */
  get memory(): MemoryManager {
    if (!this.memoryManager) {
      this.memoryManager = this.createMemoryManager(this.memoryConfig ?? { enabled: true });
    }
    return this.memoryManager;
  }

  /**
   * Flush all pending asynchronous memory writes and optional mirror exports.
   */
  async flushMemory(): Promise<void> {
    if (this.memoryManager) {
      await this.memoryManager.flush();
    }
  }

  /**
   * Create or open a Session for a specific userId and sessionId.
   */
  session(options: SessionOptions): Session {
    const wantsMemory = options.memory !== undefined && options.memory !== false;
    const manager = wantsMemory ? this.memory : this.memoryManager;

    return new Session({
      userId: options.userId,
      sessionId: options.sessionId,
      system: options.system,
      systemContext: options.systemContext,
      metadata: options.metadata,
      pinnedTarget: options.pinnedTarget,
      pinSession: options.pinSession,
      reasoning: options.reasoning ?? this.defaultReasoning,
      memory: options.memory,
      memoryManager: manager,
      storage: this.storage,
      provider: this.provider,
      contextBuilder: this.contextBuilder,
    });
  }

  /**
   * Load an existing session if present in storage, otherwise returns null.
   */
  async loadSession(
    userId: string,
    sessionId: string,
    options?: Pick<SessionOptions, "reasoning" | "system" | "pinSession">
  ): Promise<Session | null> {
    const existing = await this.storage.loadSession(userId, sessionId);
    if (!existing) {
      return null;
    }
    const restoredMemory = existing.memoryConfig?.enabled
      ? {
          enabled: true,
          tags: existing.memoryConfig.tags,
          readTags: existing.memoryConfig.readTags,
          writeTags: existing.memoryConfig.writeTags,
          extractMode: existing.memoryConfig.extractMode,
          injectionPosition: existing.memoryConfig.injectionPosition,
          allowSharedWrite: existing.memoryConfig.allowSharedWrite,
        }
      : undefined;

    return this.session({
      userId,
      sessionId,
      system: options?.system,
      systemContext: existing.systemContext,
      metadata: existing.metadata,
      pinnedTarget: existing.pinnedTarget?.index ?? existing.pinnedTarget?.baseUrl,
      pinSession: options?.pinSession,
      reasoning: options?.reasoning,
      memory: restoredMemory,
    });
  }

  /**
   * List all stored sessions for a given userId with optional filtering and pagination.
   */
  async listSessions(userId: string, options?: ListSessionsOptions): Promise<SessionData[]> {
    return this.storage.listSessions(userId, options);
  }

  /**
   * Close storage connections and release resources (synchronous).
   * Prefer `closeAsync()` when you need to guarantee pending async memory writes flush first.
   */
  close(): void {
    if (this.memoryManager) {
      this.memoryManager.cancelPendingTimers();
      if (this.ownsMemoryStorage || this.memoryManager.storage instanceof SQLiteMemoryStorage) {
        void this.memoryManager.storage.close();
      }
    }
    if ("close" in this.storage && typeof (this.storage as any).close === "function") {
      (this.storage as any).close();
    }
  }

  /**
   * Gracefully flush pending memory writes and close all storage connections.
   */
  async closeAsync(): Promise<void> {
    if (this.memoryManager) {
      await this.memoryManager.flush();
    }
    this.close();
  }

  /**
   * Delete a session by userId and sessionId.
   */
  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    const deleted = await this.storage.deleteSession(userId, sessionId);
    let cur: any = this.provider;
    while (cur) {
      if (cur instanceof LoadBalancedProvider) {
        cur.unpinSession(sessionId);
        break;
      }
      if (typeof cur.getUnderlyingProvider === "function") {
        cur = cur.getUnderlyingProvider();
      } else {
        break;
      }
    }
    return deleted;
  }

  /**
   * Access underlying storage instance.
   */
  getStorage(): IStorage {
    return this.storage;
  }

  /**
   * Access underlying provider instance.
   */
  getProvider(): IProvider {
    return this.provider;
  }

  /**
   * Access configured context builder instance.
   */
  getContextBuilder(): SessionContextBuilder {
    return this.contextBuilder;
  }
}
