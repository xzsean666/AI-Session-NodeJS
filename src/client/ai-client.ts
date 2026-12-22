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
import type { AIClientHealth, AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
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
  /**
   * Optional fail-open lifecycle hooks for observability, tracing, and metrics.
   */
  hooks?: AIClientHooks;
  /**
   * Optional structured logger (silent by default).
   */
  logger?: Logger;
}

function composeHooks(a?: AIClientHooks, b?: AIClientHooks): AIClientHooks | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    onRequestStart: (e) => { safeInvokeHook(a.onRequestStart, e); safeInvokeHook(b.onRequestStart, e); },
    onRequestEnd: (e) => { safeInvokeHook(a.onRequestEnd, e); safeInvokeHook(b.onRequestEnd, e); },
    onRequestError: (e) => { safeInvokeHook(a.onRequestError, e); safeInvokeHook(b.onRequestError, e); },
    onRetry: (e) => { safeInvokeHook(a.onRetry, e); safeInvokeHook(b.onRetry, e); },
    onFailover: (e) => { safeInvokeHook(a.onFailover, e); safeInvokeHook(b.onFailover, e); },
    onCacheHit: (e) => { safeInvokeHook(a.onCacheHit, e); safeInvokeHook(b.onCacheHit, e); },
    onCompact: (e) => { safeInvokeHook(a.onCompact, e); safeInvokeHook(b.onCompact, e); },
    onToolCall: (e) => { safeInvokeHook(a.onToolCall, e); safeInvokeHook(b.onToolCall, e); },
  };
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
  private readonly hooks?: AIClientHooks;
  private readonly logger?: Logger;
  private memoryManager?: MemoryManager;
  private ownsMemoryStorage = false;

  constructor(options: AIClientOptions) {
    if (!options || !options.provider) {
      throw new InvalidRequestError("AIClient requires a provider configuration or IProvider instance");
    }

    this.hooks = options.hooks;
    this.logger = options.logger;

    let rawProvider: IProvider;

    if ("chat" in options.provider && typeof options.provider.chat === "function") {
      rawProvider = options.provider;
    } else {
      const cfg = options.provider as ProviderConfig;
      const isLoadBalanced =
        (cfg.targets && cfg.targets.length > 0) ||
        (cfg.baseUrls && cfg.baseUrls.length > 1) ||
        (cfg.apiKeys && cfg.apiKeys.length > 1) ||
        Boolean(cfg.loadBalance) ||
        Boolean(options.sessionAffinity);

      const mergedHooks = composeHooks(this.hooks, cfg.hooks);
      const mergedLogger = cfg.logger ?? this.logger;

      if (isLoadBalanced) {
        rawProvider = new LoadBalancedProvider({
          ...cfg,
          strategy: cfg.loadBalance?.strategy,
          cooldownMs: cfg.loadBalance?.cooldownMs,
          maxRetries: cfg.loadBalance?.maxRetries,
          sessionAffinity:
            options.sessionAffinity ?? cfg.loadBalance?.sessionAffinity,
          repinOnFailover: cfg.loadBalance?.repinOnFailover,
          failoverOnAuthError: cfg.loadBalance?.failoverOnAuthError,
          maxPinnedSessions: options.maxPinnedSessions ?? cfg.loadBalance?.maxPinnedSessions,
          hooks: mergedHooks,
          logger: mergedLogger,
        });
      } else {
        rawProvider = ProviderManager.createProvider({
          ...cfg,
          hooks: mergedHooks,
          logger: mergedLogger,
        });
      }
    }

    // Apply response-level caching if configured
    if (options.cache) {
      if (options.cache === true) {
        this.provider = new CachedProvider(rawProvider, undefined, this.hooks);
      } else {
        this.provider = new CachedProvider(rawProvider, options.cache, this.hooks);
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
      metadata: options.metadata,
      pinnedTarget: options.pinnedTarget,
      pinSession: options.pinSession,
      reasoning: options.reasoning ?? this.defaultReasoning,
      memory: options.memory,
      memoryManager: manager,
      tools: options.tools,
      maxToolRounds: options.maxToolRounds,
      optimisticLocking: options.optimisticLocking,
      persistToolsOnError: options.persistToolsOnError,
      hooks: composeHooks(this.hooks, options.hooks),
      logger: options.logger ?? this.logger,
      storage: this.storage,
      provider: this.provider,
      contextBuilder: this.contextBuilder,
    });
  }

  /**
   * Returns a live health and diagnostics snapshot (provider/load-balancer, cache, storage, memory).
   */
  async getHealth(): Promise<AIClientHealth> {
    let loadBalancerHealth;
    let cacheStats;

    let curProvider: any = this.provider;
    while (curProvider) {
      if (curProvider instanceof CachedProvider && typeof curProvider.getCache === "function") {
        cacheStats = curProvider.getCache().getStats();
      }
      if (curProvider instanceof LoadBalancedProvider && typeof curProvider.getHealth === "function") {
        loadBalancerHealth = curProvider.getHealth();
      }
      if (typeof curProvider.getUnderlyingProvider === "function") {
        curProvider = curProvider.getUnderlyingProvider();
      } else {
        break;
      }
    }

    const sqlite = this.resolveSQLiteStorage();
    const isCachedStorage = this.storage instanceof CachedStorage;
    const kbStats = sqlite?.getKnowledgeStats();

    let memoryHealth: AIClientHealth["memory"] = { enabled: false };
    if (this.memoryManager) {
      try {
        const stats = await this.memoryManager.getStats();
        memoryHealth = {
          enabled: true,
          totalMemories: stats.totalMemories,
          activeMemories: stats.activeMemories,
          tagCount: stats.tagCount,
        };
      } catch {
        memoryHealth = { enabled: true };
      }
    }

    const ok = !loadBalancerHealth || loadBalancerHealth.healthyTargets > 0;

    return {
      ok,
      provider: {
        protocol: this.provider.protocol,
        loadBalancer: loadBalancerHealth,
      },
      cache: cacheStats,
      storage: {
        type: sqlite ? "sqlite" : this.storage.constructor?.name ?? "custom",
        cachedSessions: isCachedStorage ? (this.storage as CachedStorage).cachedCount : undefined,
        hasFTS5: kbStats?.hasFTS5,
        schemaVersion: sqlite?.getSchemaVersion(),
        indexedFiles: kbStats?.indexedFiles,
        chunks: kbStats?.chunks,
      },
      memory: memoryHealth,
      timestamp: Date.now(),
    };
  }

  /**
   * Load an existing session if present in storage, otherwise returns null.
   */
  async loadSession(
    userId: string,
    sessionId: string,
    options?: Pick<
      SessionOptions,
      "reasoning" | "system" | "pinSession" | "tools" | "maxToolRounds" | "optimisticLocking" | "persistToolsOnError" | "hooks" | "logger"
    >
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
      system: options?.system ?? existing.systemContext,
      metadata: existing.metadata,
      pinnedTarget: existing.pinnedTarget?.index ?? existing.pinnedTarget?.baseUrl,
      pinSession: options?.pinSession,
      reasoning: options?.reasoning,
      memory: restoredMemory,
      tools: options?.tools,
      maxToolRounds: options?.maxToolRounds,
      optimisticLocking: options?.optimisticLocking,
      persistToolsOnError: options?.persistToolsOnError,
      hooks: options?.hooks,
      logger: options?.logger,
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
        Promise.resolve(this.memoryManager.storage.close()).catch((err) => {
          this.logger?.warn?.("Failed to close memory storage", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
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
    Session.clearCachedVersion(this.storage, userId, sessionId);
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
