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
import { acquireSessionLock } from "../session/session-locks.js";
import { ContextManager, type ContextManagerOptions } from "../context/context-manager.js";
import type { SessionOptions, SessionData } from "../types/session.js";
import type { MemoryConfig } from "../types/memory.js";
import type { AIClientHealth, AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import type { IMemoryStorage } from "../storage/memory-storage-interface.js";
import { SQLiteMemoryStorage } from "../storage/sqlite-memory-store.js";
import { InMemoryMemoryStorage } from "../storage/memory-store-inmemory.js";
import { MemoryManager } from "../memory/memory-manager.js";
import type {
  KnowledgeConfig,
  KeywordExpandConfig,
  ExternalContextOptions,
  ExternalContextResult,
} from "../types/knowledge.js";
import {
  composeKnowledgeTransformQuery,
  composeMemoryTransformQuery,
  createRemoteKeywordExpander,
  type RemoteKeywordExpander,
} from "../knowledge/keyword-expand-client.js";
import type { IKnowledgeStore } from "../storage/knowledge-store-interface.js";
import { SQLiteKnowledgeStore } from "../storage/sqlite-knowledge-store.js";
import { InMemoryKnowledgeStore } from "../storage/knowledge-store-inmemory.js";
import { KnowledgeService } from "../knowledge/knowledge-service.js";
import type { ExternalCacheConfig } from "../types/external-cache.js";
import type { IExternalCacheStore } from "../storage/external-cache-store-interface.js";
import { SQLiteExternalCacheStore } from "../storage/sqlite-external-cache-store.js";
import { InMemoryExternalCacheStore } from "../storage/external-cache-store-inmemory.js";
import { ExternalCacheService } from "../knowledge/external-cache-service.js";
import type { SessionRecallConfig } from "../types/session-recall.js";
import type { ISessionRecallStore } from "../storage/session-recall-store-interface.js";
import { InMemorySessionRecallStore } from "../storage/session-recall-store-inmemory.js";
import { SQLiteSessionRecallStore } from "../storage/sqlite-session-recall-store.js";
import { SessionRecallService } from "../session/session-recall-service.js";
import { formatRetrievedMemories } from "../memory/memory-retriever.js";
import { resolveSessionTags } from "../memory/tag-utils.js";
import { defaultTokenEstimator } from "../context/token-estimator.js";
import { DEFAULT_MEMORY_DEFAULTS } from "../types/memory.js";
import { InvalidRequestError } from "../types/errors.js";
import type { ToolSpec } from "../types/session.js";
import { ToolRegistry, type McpInitPolicy, type McpRegistration } from "../tools/tool-registry.js";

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
   * Enable explicit provider prompt caching breakpoints by default across all sessions
   * (e.g. Anthropic `cache_control: { type: "ephemeral" }` on system and tools).
   */
  cacheControl?: boolean;
  /**
   * Enable or configure global persistent cross-session memory.
   * By default shares the same `node:sqlite` connection as `SQLiteStorage` (`./data/ai-session.db`).
   */
  memory?: boolean | MemoryConfig;
  /**
   * Configure the unified dual-pool knowledge subsystem (`client.knowledge`).
   * By default shares the same `node:sqlite` connection as `SQLiteStorage` using physically isolated tables.
   */
  knowledge?: boolean | KnowledgeConfig;
  /**
   * Configure the unified public external knowledge cache (`client.knowledge.cache`, `ai_ext_cache_*`)
   * shared by opt-in Tool/MCP `knowledgeCache` results and verified `web_search` inline extractions.
   */
  externalCache?: boolean | ExternalCacheConfig;
  /**
   * Configure generic, low-token cross-session recall (`client.sessionRecall`).
   * Keeps its own recall index (`ai_session_recall_*`) separate from `ai_sessions` so
   * background summary updates never trigger optimistic-lock conflicts.
   */
  sessionRecall?: boolean | SessionRecallConfig;
  /**
   * Opt-in remote multilingual keyword semantic expansion (`keyword-semantic-service`).
   * Simply supplying `{ baseUrl }` automatically enables fail-open query expansion on
   * `client.knowledge` (and `client.memory` unless `applyToMemory: false`).
   */
  keywordExpand?: KeywordExpandConfig;
  /**
   * Client-wide custom tools registered immediately on `client.tools` and inherited by sessions
   * (unless a session sets `inheritClientTools: false`).
   */
  tools?: ToolSpec[];
  /**
   * Declarative MCP server configurations (any remote Streamable HTTP `{ url, apiKey?, apiKeyHeader?, headers? }`
   * or existing `McpLikeClient` instance).
   * Connected lazily on first session turn (or explicitly via `await client.tools.ready()`).
   */
  mcp?: McpRegistration[];
  /**
   * Behavior when lazy initialization of declarative `mcp` servers fails on first turn.
   * Defaults to `"throw"` (fail fast). Set `"warn"` to degrade gracefully and keep local tools/chat working.
   */
  mcpInitPolicy?: McpInitPolicy;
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
    onRequestCancel: (e) => { safeInvokeHook(a.onRequestCancel, e); safeInvokeHook(b.onRequestCancel, e); },
    onRetry: (e) => { safeInvokeHook(a.onRetry, e); safeInvokeHook(b.onRetry, e); },
    onFailover: (e) => { safeInvokeHook(a.onFailover, e); safeInvokeHook(b.onFailover, e); },
    onCacheHit: (e) => { safeInvokeHook(a.onCacheHit, e); safeInvokeHook(b.onCacheHit, e); },
    onCompact: (e) => { safeInvokeHook(a.onCompact, e); safeInvokeHook(b.onCompact, e); },
    onToolCall: (e) => { safeInvokeHook(a.onToolCall, e); safeInvokeHook(b.onToolCall, e); },
    onKnowledgeSearch: (e) => { safeInvokeHook(a.onKnowledgeSearch, e); safeInvokeHook(b.onKnowledgeSearch, e); },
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
  private readonly knowledgeConfig?: KnowledgeConfig;
  private readonly externalCacheConfig?: ExternalCacheConfig;
  private readonly keywordExpandConfig?: KeywordExpandConfig;
  private readonly keywordExpander?: RemoteKeywordExpander;
  private readonly defaultReasoning?: ReasoningSetting;
  private readonly defaultCacheControl?: boolean;
  private readonly hooks?: AIClientHooks;
  private readonly logger?: Logger;
  private memoryManager?: MemoryManager;
  private knowledgeService?: KnowledgeService;
  private externalCacheService?: ExternalCacheService;
  private readonly sessionRecallConfig?: SessionRecallConfig;
  private sessionRecallService?: SessionRecallService;
  private readonly toolRegistry: ToolRegistry;
  private ownsMemoryStorage = false;
  private ownsKnowledgeStore = false;
  private ownsExternalCacheStore = false;
  private ownsSessionRecallStore = false;

  constructor(options: AIClientOptions) {
    if (!options || !options.provider) {
      throw new InvalidRequestError("AIClient requires a provider configuration or IProvider instance");
    }

    this.hooks = options.hooks;
    this.logger = options.logger;

    let rawProvider: IProvider;
    let providerHooks: AIClientHooks | undefined = this.hooks;

    if ("chat" in options.provider && typeof options.provider.chat === "function") {
      rawProvider = options.provider;
    } else {
      const cfg = options.provider as ProviderConfig;
      const lbCfg = options.provider as Partial<LoadBalancedProviderOptions>;
      const isLoadBalanced =
        (cfg.targets && cfg.targets.length > 0) ||
        (cfg.baseUrls && cfg.baseUrls.length > 1) ||
        (cfg.apiKeys && cfg.apiKeys.length > 1) ||
        Boolean(cfg.loadBalance) ||
        Boolean(lbCfg.strategy) ||
        lbCfg.cooldownMs !== undefined ||
        lbCfg.maxRetries !== undefined ||
        lbCfg.repinOnFailover !== undefined ||
        lbCfg.failoverOnAuthError !== undefined ||
        lbCfg.maxPinnedSessions !== undefined ||
        lbCfg.sessionAffinity !== undefined ||
        Boolean(options.sessionAffinity);

      const mergedHooks = composeHooks(this.hooks, cfg.hooks);
      providerHooks = mergedHooks;
      const mergedLogger = cfg.logger ?? this.logger;

      if (isLoadBalanced) {
        rawProvider = new LoadBalancedProvider({
          ...cfg,
          strategy: cfg.loadBalance?.strategy ?? lbCfg.strategy,
          cooldownMs: cfg.loadBalance?.cooldownMs ?? lbCfg.cooldownMs,
          maxRetries: cfg.loadBalance?.maxRetries ?? lbCfg.maxRetries,
          sessionAffinity:
            options.sessionAffinity ?? cfg.loadBalance?.sessionAffinity ?? lbCfg.sessionAffinity,
          repinOnFailover: cfg.loadBalance?.repinOnFailover ?? lbCfg.repinOnFailover,
          failoverOnAuthError: cfg.loadBalance?.failoverOnAuthError ?? lbCfg.failoverOnAuthError,
          maxPinnedSessions:
            options.maxPinnedSessions ?? cfg.loadBalance?.maxPinnedSessions ?? lbCfg.maxPinnedSessions,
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
        this.provider = new CachedProvider(rawProvider, undefined, providerHooks);
      } else {
        this.provider = new CachedProvider(rawProvider, options.cache, providerHooks);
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
      } catch (err) {
        // Fallback to MemoryStorage when running in environments without filesystem/node:sqlite (e.g. Cloudflare Worker)
        this.logger?.warn?.("SQLiteStorage initialization failed; falling back to MemoryStorage", {
          dbPath: options.dbPath ?? "./data/ai-session.db",
          error: err instanceof Error ? err.message : String(err),
        });
        baseStorage = new MemoryStorage();
      }
    }

    // Apply storage L1 caching if configured
    if (options.storageCache) {
      const storageOpts = typeof options.storageCache === "object" ? options.storageCache : undefined;
      this.storage = new CachedStorage(baseStorage, {
        ...storageOpts,
        logger: storageOpts?.logger ?? this.logger,
      });
    } else {
      this.storage = baseStorage;
    }

    this.defaultReasoning = options.reasoning;
    this.defaultCacheControl = options.cacheControl;
    this.contextBuilder =
      options.contextBuilder ?? new ContextManager(options.contextOptions);

    if (options.keywordExpand && options.keywordExpand.enabled !== false) {
      this.keywordExpandConfig = options.keywordExpand;
      this.keywordExpander = createRemoteKeywordExpander({
        ...options.keywordExpand,
        onError:
          options.keywordExpand.onError ??
          ((err) =>
            this.logger?.warn?.("keywordExpand request failed (fail-open)", {
              error: err instanceof Error ? err.message : String(err),
            })),
      });
    }

    if (options.memory) {
      this.memoryConfig = options.memory === true ? { enabled: true } : options.memory;
      if (this.memoryConfig.enabled !== false) {
        this.memoryManager = this.createMemoryManager(this.memoryConfig);
      }
    }

    const rawExternalCacheCfg =
      options.externalCache ??
      (typeof options.knowledge === "object" ? options.knowledge.cache : undefined);
    if (rawExternalCacheCfg) {
      this.externalCacheConfig =
        rawExternalCacheCfg === true ? { enabled: true } : rawExternalCacheCfg;
      if (this.externalCacheConfig.enabled !== false) {
        this.externalCacheService = this.createExternalCacheService(this.externalCacheConfig);
      }
    }

    if (options.knowledge) {
      this.knowledgeConfig = options.knowledge === true ? { enabled: true } : options.knowledge;
      if (this.knowledgeConfig.enabled !== false) {
        this.knowledgeService = this.createKnowledgeService(this.knowledgeConfig);
      }
    }

    if (options.sessionRecall) {
      this.sessionRecallConfig =
        options.sessionRecall === true ? { enabled: true } : options.sessionRecall;
      if (this.sessionRecallConfig.enabled !== false) {
        this.sessionRecallService = this.createSessionRecallService(this.sessionRecallConfig);
      }
    }

    this.toolRegistry = new ToolRegistry({
      logger: this.logger,
      tools: options.tools,
      mcp: options.mcp,
      mcpInitPolicy: options.mcpInitPolicy,
    });
  }

  private resolveSQLiteStorage(): SQLiteStorage | undefined {
    let cur: unknown = this.storage;
    while (cur && typeof cur === "object") {
      if (cur instanceof SQLiteStorage) {
        return cur;
      }
      const wrapper = cur as { getUnderlyingStorage?: () => unknown };
      if (typeof wrapper.getUnderlyingStorage === "function") {
        cur = wrapper.getUnderlyingStorage();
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
        memStorage = new SQLiteMemoryStorage({
          dbPath: config.memoryDbPath,
          ownsConnection: true,
          tokenizer: config.tokenizer,
        });
        this.ownsMemoryStorage = true;
      } catch (err) {
        this.logger?.warn?.("SQLiteMemoryStorage initialization failed; falling back to InMemoryMemoryStorage", {
          memoryDbPath: config.memoryDbPath,
          error: err instanceof Error ? err.message : String(err),
        });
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
            tokenizer: config.tokenizer,
          });
          this.ownsMemoryStorage = false;
        } catch (err) {
          this.logger?.warn?.("Shared SQLiteMemoryStorage initialization failed; falling back to InMemoryMemoryStorage", {
            error: err instanceof Error ? err.message : String(err),
          });
          memStorage = new InMemoryMemoryStorage();
          this.ownsMemoryStorage = true;
        }
      } else {
        memStorage = new InMemoryMemoryStorage();
        this.ownsMemoryStorage = true;
      }
    }

    const effectiveMode = config.extractMode ?? DEFAULT_MEMORY_DEFAULTS.extractMode;
    let effectiveConfig: MemoryConfig =
      effectiveMode === "async" && !config.extractProvider && !config.extractor
        ? { ...config, extractMode: "async", extractProvider: this.provider }
        : config;

    if (this.keywordExpander && this.keywordExpandConfig?.applyToMemory !== false) {
      effectiveConfig = {
        ...effectiveConfig,
        retrieval: {
          ...effectiveConfig.retrieval,
          transformQuery: composeMemoryTransformQuery(
            effectiveConfig.retrieval?.transformQuery,
            this.keywordExpander
          ),
        },
      };
    }

    return new MemoryManager(memStorage, effectiveConfig);
  }

  private createKnowledgeService(config: KnowledgeConfig): KnowledgeService {
    let kbStore: IKnowledgeStore;

    if (config.store) {
      kbStore = config.store;
      this.ownsKnowledgeStore = false;
    } else if (config.knowledgeDbPath) {
      try {
        kbStore = new SQLiteKnowledgeStore({
          dbPath: config.knowledgeDbPath,
          ownsConnection: true,
          tokenizer: config.tokenizer,
        });
        this.ownsKnowledgeStore = true;
      } catch (err) {
        this.logger?.warn?.("SQLiteKnowledgeStore initialization failed; falling back to InMemoryKnowledgeStore", {
          knowledgeDbPath: config.knowledgeDbPath,
          error: err instanceof Error ? err.message : String(err),
        });
        kbStore = new InMemoryKnowledgeStore();
        this.ownsKnowledgeStore = true;
      }
    } else {
      const sqlite = this.resolveSQLiteStorage();
      if (sqlite && typeof sqlite.getRawDatabase === "function") {
        try {
          kbStore = new SQLiteKnowledgeStore({
            db: sqlite.getRawDatabase(),
            ownsConnection: false,
            tokenizer: config.tokenizer,
          });
          this.ownsKnowledgeStore = false;
        } catch (err) {
          this.logger?.warn?.("Shared SQLiteKnowledgeStore initialization failed; falling back to InMemoryKnowledgeStore", {
            error: err instanceof Error ? err.message : String(err),
          });
          kbStore = new InMemoryKnowledgeStore();
          this.ownsKnowledgeStore = true;
        }
      } else {
        kbStore = new InMemoryKnowledgeStore();
        this.ownsKnowledgeStore = true;
      }
    }

    const effectiveTransformQuery = this.keywordExpander
      ? composeKnowledgeTransformQuery(config.transformQuery, this.keywordExpander)
      : config.transformQuery;
    const enableRemoteVector =
      Boolean(this.keywordExpander) && this.keywordExpandConfig?.vectorSearch !== false;
    const enableVectorSync =
      enableRemoteVector && this.keywordExpandConfig?.syncVectors !== false;

    return new KnowledgeService(kbStore, {
      ...config,
      transformQuery: effectiveTransformQuery,
      vectorSearch: config.vectorSearch ?? (enableRemoteVector ? this.keywordExpander!.vectorSearch : undefined),
      vectorSync: enableVectorSync
        ? {
            upsert: (input) => this.keywordExpander!.upsertKbChunks(input),
            remove: (input) => this.keywordExpander!.deleteKbChunks(input),
          }
        : undefined,
      externalCache: this.externalCacheService,
      onSearch: (event) => safeInvokeHook(this.hooks?.onKnowledgeSearch, event),
    });
  }

  private createExternalCacheService(config: ExternalCacheConfig): ExternalCacheService {
    let cacheStore: IExternalCacheStore;

    if (config.store) {
      cacheStore = config.store;
      this.ownsExternalCacheStore = false;
    } else if (config.cacheDbPath) {
      try {
        cacheStore = new SQLiteExternalCacheStore({
          dbPath: config.cacheDbPath,
          ownsConnection: true,
          tokenizer: config.tokenizer,
        });
        this.ownsExternalCacheStore = true;
      } catch (err) {
        this.logger?.warn?.(
          "SQLiteExternalCacheStore initialization failed; falling back to InMemoryExternalCacheStore",
          {
            cacheDbPath: config.cacheDbPath,
            error: err instanceof Error ? err.message : String(err),
          }
        );
        cacheStore = new InMemoryExternalCacheStore();
        this.ownsExternalCacheStore = true;
      }
    } else {
      const sqlite = this.resolveSQLiteStorage();
      if (sqlite && typeof sqlite.getRawDatabase === "function") {
        try {
          cacheStore = new SQLiteExternalCacheStore({
            db: sqlite.getRawDatabase(),
            ownsConnection: false,
            tokenizer: config.tokenizer,
          });
          this.ownsExternalCacheStore = false;
        } catch (err) {
          this.logger?.warn?.(
            "Shared SQLiteExternalCacheStore initialization failed; falling back to InMemoryExternalCacheStore",
            { error: err instanceof Error ? err.message : String(err) }
          );
          cacheStore = new InMemoryExternalCacheStore();
          this.ownsExternalCacheStore = true;
        }
      } else {
        cacheStore = new InMemoryExternalCacheStore();
        this.ownsExternalCacheStore = true;
      }
    }

    return new ExternalCacheService(cacheStore, config);
  }

  private createSessionRecallService(config: SessionRecallConfig): SessionRecallService {
    let recallStore: ISessionRecallStore;

    if (config.store) {
      recallStore = config.store;
      this.ownsSessionRecallStore = false;
    } else if (config.dbPath) {
      try {
        recallStore = new SQLiteSessionRecallStore({
          dbPath: config.dbPath,
          ownsConnection: true,
          tokenizer: config.tokenizer,
        });
        this.ownsSessionRecallStore = true;
      } catch (err) {
        this.logger?.warn?.(
          "SQLiteSessionRecallStore initialization failed; falling back to InMemorySessionRecallStore",
          {
            dbPath: config.dbPath,
            error: err instanceof Error ? err.message : String(err),
          }
        );
        recallStore = new InMemorySessionRecallStore();
        this.ownsSessionRecallStore = true;
      }
    } else {
      const sqlite = this.resolveSQLiteStorage();
      if (sqlite && typeof sqlite.getRawDatabase === "function") {
        try {
          recallStore = new SQLiteSessionRecallStore({
            db: sqlite.getRawDatabase(),
            ownsConnection: false,
            tokenizer: config.tokenizer,
          });
          this.ownsSessionRecallStore = false;
        } catch (err) {
          this.logger?.warn?.(
            "Shared SQLiteSessionRecallStore initialization failed; falling back to InMemorySessionRecallStore",
            { error: err instanceof Error ? err.message : String(err) }
          );
          recallStore = new InMemorySessionRecallStore();
          this.ownsSessionRecallStore = true;
        }
      } else {
        recallStore = new InMemorySessionRecallStore();
        this.ownsSessionRecallStore = true;
      }
    }

    const vecCfg = config.vector && typeof config.vector === "object" ? config.vector : undefined;
    const vecEnabled = config.vector !== false && vecCfg?.enabled !== false;
    let isolatedVectorExpander: RemoteKeywordExpander | undefined;
    if (vecEnabled && this.keywordExpandConfig && this.keywordExpandConfig.enabled !== false) {
      const baseNs = this.keywordExpandConfig.namespace?.trim() || "default";
      const sessionNs = vecCfg?.namespace?.trim() || `${baseNs}:sessions`;
      isolatedVectorExpander = createRemoteKeywordExpander({
        ...this.keywordExpandConfig,
        namespace: sessionNs,
        vectorMinScore: vecCfg?.minScore ?? this.keywordExpandConfig.vectorMinScore ?? 0.3,
        autoIngest: false,
        onError:
          this.keywordExpandConfig.onError ??
          ((err) =>
            this.logger?.warn?.("SessionRecall vector request failed (fail-open)", {
              error: err instanceof Error ? err.message : String(err),
            })),
      });
    }

    return new SessionRecallService({
      ...config,
      storage: this.storage,
      store: recallStore,
      provider: this.provider,
      vectorExpander: isolatedVectorExpander,
      logger: config.logger ?? this.logger,
    });
  }

  /**
   * Access the shared `SessionRecallService` instance (lazily initialized on first access).
   */
  get sessionRecall(): SessionRecallService {
    if (!this.sessionRecallService) {
      this.sessionRecallService = this.createSessionRecallService(
        this.sessionRecallConfig ?? { enabled: true }
      );
    }
    return this.sessionRecallService;
  }

  private getExternalCacheService(ensureInitialized: boolean): ExternalCacheService | undefined {
    if (ensureInitialized && !this.externalCacheService) {
      this.externalCacheService = this.createExternalCacheService(
        this.externalCacheConfig ?? { enabled: true }
      );
    }
    return this.externalCacheService;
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
   * Access the shared dual-pool `KnowledgeService` instance (lazily initialized on first access).
   * Exposes isolated `client.knowledge.kb` and `client.knowledge.tag` pools plus `createTool()`.
   */
  get knowledge(): KnowledgeService {
    if (!this.externalCacheService && this.externalCacheConfig?.enabled !== false) {
      this.externalCacheService = this.createExternalCacheService(
        this.externalCacheConfig ?? { enabled: true }
      );
    }
    if (!this.knowledgeService) {
      this.knowledgeService = this.createKnowledgeService(this.knowledgeConfig ?? { enabled: true });
    }
    return this.knowledgeService;
  }

  /**
   * Access the client-wide `ToolRegistry` for registering local custom `ToolSpec` tools or
   * connecting any remote Streamable HTTP MCP server / `McpLikeClient`.
   * Registered tools are automatically available to sessions unless `inheritClientTools: false`.
   */
  get tools(): ToolRegistry {
    return this.toolRegistry;
  }

  /**
   * Generic helper that retrieves grounded knowledge and/or persistent memories for any external
   * conversation, streaming, voice, or agent loop outside `Session.chat()`.
   */
  async buildExternalContext(options: ExternalContextOptions): Promise<ExternalContextResult> {
    const parts: string[] = [];
    if (options.prompt && options.prompt.trim().length > 0) {
      parts.push(options.prompt.trim());
    }

    let knowledgeResult: ExternalContextResult["knowledge"];
    let memoryResult: ExternalContextResult["memory"];

    const kbPromise = options.knowledge
      ? this.knowledge.buildContext({
          kbs: options.knowledge.kbs,
          userId: options.userId,
          readTags: options.knowledge.readTags ?? options.knowledge.tags,
          query: options.query,
          history: options.history,
          limit: options.knowledge.limit,
          maxTokens: options.knowledge.maxTokens,
          includeTOC: options.knowledge.includeTOC,
          fallbackOnNoMatch: options.knowledge.fallbackOnNoMatch,
          vectorSearch: options.knowledge.vectorSearch,
          transformQuery: options.knowledge.transformQuery,
        })
      : Promise.resolve(undefined);

    const memPromise = options.memory
      ? (async () => {
          const mgr = this.memory;
          const resolved = resolveSessionTags(options.userId, {
            tags: options.memory?.tags,
            readTags: options.memory?.readTags,
            defaultTags: mgr.config.defaultTags,
            allowSharedWrite: false,
            maxTags: mgr.config.security?.maxTagsPerSession ?? DEFAULT_MEMORY_DEFAULTS.maxTagsPerSession,
          });
          const retrieved = await mgr.retriever.retrieve({
            query: options.query,
            readTags: resolved.readTags,
            userId: options.userId,
            options: {
              ...mgr.config.retrieval,
              topK: options.memory?.topK ?? mgr.config.retrieval?.topK,
              maxMemoryTokens: options.memory?.maxTokens ?? mgr.config.retrieval?.maxMemoryTokens,
              minScore: options.memory?.minScore ?? mgr.config.retrieval?.minScore,
            },
            hooks: mgr.config.hooks,
            recordHits: false,
          });
          const formattedContext =
            retrieved.formattedContext || formatRetrievedMemories(retrieved.memories);
          return {
            formattedContext,
            memories: retrieved.memories,
            tokens: defaultTokenEstimator(formattedContext),
          };
        })()
      : Promise.resolve(undefined);

    const [kbRes, memRes] = await Promise.all([kbPromise, memPromise]);
    if (kbRes) {
      knowledgeResult = kbRes;
      if (kbRes.systemPrompt) parts.push(kbRes.systemPrompt);
    }
    if (memRes) {
      memoryResult = memRes;
      if (memRes.formattedContext) parts.push(memRes.formattedContext);
    }

    const systemPrompt = parts.join("\n\n");
    return {
      systemPrompt,
      injectedTokens: defaultTokenEstimator(systemPrompt),
      knowledge: knowledgeResult,
      memory: memoryResult,
    };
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
    const wantsMemory =
      (options.memory !== undefined && options.memory !== false) ||
      Boolean(options.memorySources && options.memorySources.length > 0);
    const manager = wantsMemory ? this.memory : this.memoryManager;
    const wantsKnowledge = Boolean(
      options.knowledge &&
        (Boolean(options.knowledge.autoRoute) ||
          (options.knowledge.kbs && options.knowledge.kbs.length > 0) ||
          (options.knowledge.readTags && options.knowledge.readTags.length > 0) ||
          (options.knowledge.tags && options.knowledge.tags.length > 0))
    );
    const kbService = wantsKnowledge ? this.knowledge : this.knowledgeService;
    const wantsWebCache =
      (options.webCache !== undefined && options.webCache !== false) ||
      Boolean(options.tools?.some((t) => Boolean(t.knowledgeCache))) ||
      (options.inheritClientTools !== false &&
        this.toolRegistry.getTools().some((t) => Boolean(t.knowledgeCache)));
    const extCache = this.getExternalCacheService(wantsWebCache);

    return new Session({
      userId: options.userId,
      sessionId: options.sessionId,
      system: options.system,
      knowledge: options.knowledge,
      knowledgeService: kbService,
      resolveKnowledgeService: () => this.knowledge,
      webCache: options.webCache,
      externalCache: extCache,
      metadata: options.metadata,
      pinnedTarget: options.pinnedTarget,
      pinSession: options.pinSession,
      reasoning: options.reasoning ?? this.defaultReasoning,
      cacheControl: options.cacheControl ?? this.defaultCacheControl,
      memory: options.memory,
      memorySources: options.memorySources,
      memoryManager: manager,
      resolveMemoryManager: () => this.memory,
      tools: options.tools,
      toolRegistry: this.toolRegistry,
      inheritClientTools: options.inheritClientTools,
      maxToolRounds: options.maxToolRounds,
      parallelToolCalls: options.parallelToolCalls,
      toolTimeoutMs: options.toolTimeoutMs,
      optimisticLocking: options.optimisticLocking,
      persistToolsOnError: options.persistToolsOnError,
      hooks: composeHooks(this.hooks, options.hooks),
      logger: options.logger ?? this.logger,
      onSessionPersisted: this.sessionRecallService
        ? (data) => this.sessionRecallService?.onSessionUpdated(data)
        : undefined,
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

    let curProvider: unknown = this.provider;
    while (curProvider && typeof curProvider === "object") {
      if (curProvider instanceof CachedProvider && typeof curProvider.getCache === "function") {
        cacheStats = curProvider.getCache().getStats();
      }
      if (curProvider instanceof LoadBalancedProvider && typeof curProvider.getHealth === "function") {
        loadBalancerHealth = curProvider.getHealth();
      }
      const wrapper = curProvider as { getUnderlyingProvider?: () => unknown };
      if (typeof wrapper.getUnderlyingProvider === "function") {
        curProvider = wrapper.getUnderlyingProvider();
      } else {
        break;
      }
    }

    const sqlite = this.resolveSQLiteStorage();
    const isCachedStorage = this.storage instanceof CachedStorage;

    let knowledgeHealth: AIClientHealth["knowledge"] = { enabled: false };
    if (this.knowledgeService) {
      const kbStats = this.knowledgeService.getStats();
      knowledgeHealth = {
        enabled: true,
        kb: kbStats.kb,
        tag: kbStats.tag,
        ...(this.externalCacheService ? { cache: this.externalCacheService.getStats() } : {}),
      };
    } else if (this.externalCacheService) {
      knowledgeHealth = {
        enabled: false,
        cache: this.externalCacheService.getStats(),
      };
    }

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
        schemaVersion: sqlite?.getSchemaVersion(),
      },
      knowledge: knowledgeHealth,
      memory: memoryHealth,
      tools: this.toolRegistry.getStats(),
      sessionRecall: this.sessionRecallService
        ? { enabled: true, ...this.sessionRecallService.getStats() }
        : { enabled: false },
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
      "reasoning" | "system" | "knowledge" | "webCache" | "memory" | "memorySources" | "pinSession" | "tools" | "inheritClientTools" | "maxToolRounds" | "optimisticLocking" | "persistToolsOnError" | "hooks" | "logger"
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
          memorySources: existing.memoryConfig.memorySources,
          extractMode: existing.memoryConfig.extractMode,
          injectionPosition: existing.memoryConfig.injectionPosition,
          allowSharedWrite: existing.memoryConfig.allowSharedWrite,
        }
      : undefined;

    const effectiveMemory = options?.memory !== undefined ? options.memory : restoredMemory;
    const hasRestoredSources = Boolean(existing.memoryConfig?.memorySources?.length);
    const wantsMemory =
      (effectiveMemory !== undefined && effectiveMemory !== false) ||
      Boolean(options?.memorySources && options.memorySources.length > 0) ||
      hasRestoredSources;
    const manager = wantsMemory ? this.memory : this.memoryManager;
    const wantsKnowledge = Boolean(
      options?.knowledge &&
        (Boolean(options.knowledge.autoRoute) ||
          (options.knowledge.kbs && options.knowledge.kbs.length > 0) ||
          (options.knowledge.readTags && options.knowledge.readTags.length > 0) ||
          (options.knowledge.tags && options.knowledge.tags.length > 0))
    );
    const kbService = wantsKnowledge ? this.knowledge : this.knowledgeService;
    const wantsWebCache = options?.webCache !== undefined && options?.webCache !== false;
    const extCache = this.getExternalCacheService(wantsWebCache);

    return new Session({
      userId,
      sessionId,
      system: options?.system ?? existing.systemContext,
      knowledge: options?.knowledge,
      knowledgeService: kbService,
      resolveKnowledgeService: () => this.knowledge,
      webCache: options?.webCache,
      externalCache: extCache,
      metadata: existing.metadata,
      pinnedTarget: existing.pinnedTarget?.index ?? existing.pinnedTarget?.baseUrl,
      pinSession: options?.pinSession,
      reasoning: options?.reasoning ?? this.defaultReasoning,
      memory: effectiveMemory,
      memorySources: options?.memorySources,
      memoryManager: manager,
      resolveMemoryManager: () => this.memory,
      tools: options?.tools,
      toolRegistry: this.toolRegistry,
      inheritClientTools: options?.inheritClientTools,
      maxToolRounds: options?.maxToolRounds,
      optimisticLocking: options?.optimisticLocking,
      persistToolsOnError: options?.persistToolsOnError,
      hooks: composeHooks(this.hooks, options?.hooks),
      logger: options?.logger ?? this.logger,
      onSessionPersisted: this.sessionRecallService
        ? (data) => this.sessionRecallService?.onSessionUpdated(data)
        : undefined,
      storage: this.storage,
      provider: this.provider,
      contextBuilder: this.contextBuilder,
      initialData: existing,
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
    if (this.externalCacheService) {
      if (
        this.ownsExternalCacheStore ||
        this.externalCacheService.store instanceof SQLiteExternalCacheStore
      ) {
        Promise.resolve(this.externalCacheService.store.close()).catch((err) => {
          this.logger?.warn?.("Failed to close external cache store", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
    if (this.knowledgeService) {
      this.knowledgeService.closeWatchers();
      if (this.ownsKnowledgeStore || this.knowledgeService.store instanceof SQLiteKnowledgeStore) {
        Promise.resolve(this.knowledgeService.store.close()).catch((err) => {
          this.logger?.warn?.("Failed to close knowledge store", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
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
    if (this.sessionRecallService) {
      this.sessionRecallService.cancelPendingTimers();
      if (this.ownsSessionRecallStore || this.sessionRecallService.store instanceof SQLiteSessionRecallStore) {
        Promise.resolve(this.sessionRecallService.store.close()).catch((err) => {
          this.logger?.warn?.("Failed to close session recall store", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
    Promise.resolve(this.toolRegistry.close()).catch((err) => {
      this.logger?.warn?.("Failed to close MCP tool sources", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    const closable = this.storage as { close?: () => void };
    if (typeof closable.close === "function") {
      closable.close();
    }
  }

  /**
   * Gracefully flush pending memory writes and close all storage connections.
   */
  async closeAsync(): Promise<void> {
    if (this.memoryManager) {
      await this.memoryManager.flush();
    }
    if (this.sessionRecallService) {
      await this.sessionRecallService.flush();
    }
    await this.toolRegistry.close();
    this.close();
  }

  /**
   * Delete a session by userId and sessionId.
   */
  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    return acquireSessionLock(this.storage, userId, sessionId, async () => {
      const deleted = await this.storage.deleteSession(userId, sessionId);
      if (this.sessionRecallService) {
        await this.sessionRecallService.deleteSession(userId, sessionId).catch(() => {});
      }
      Session.clearCachedVersion(this.storage, userId, sessionId);
      let cur: unknown = this.provider;
      while (cur && typeof cur === "object") {
        if (cur instanceof LoadBalancedProvider) {
          cur.unpinSession(sessionId, userId);
          break;
        }
        const wrapper = cur as { getUnderlyingProvider?: () => unknown };
        if (typeof wrapper.getUnderlyingProvider === "function") {
          cur = wrapper.getUnderlyingProvider();
        } else {
          break;
        }
      }
      return deleted;
    });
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
