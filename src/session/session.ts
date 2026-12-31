import type { IStorage } from "../storage/storage.js";
import type { IProvider } from "../provider/provider.js";
import type { Message, MessageInput } from "../types/message.js";
import type {
  PinnedTargetInfo, SessionChatOptions, SessionChatResult,
  SessionData, SessionJsonOptions, SessionJsonResult, ToolSpec,
} from "../types/session.js";
import type {
  ChatMessage,
  EndpointTarget,
  ProviderChunkResponse,
  ReasoningSetting,
  SourceCitation,
  StreamSearchEvent,
} from "../types/provider.js";
import { safeInvokeHook, type AIClientHooks, type Logger } from "../types/telemetry.js";
import { LoadBalancedProvider } from "../provider/load-balanced-provider.js";
import { ConflictError, InvalidRequestError } from "../types/errors.js";
import { sanitizeUnmatchedToolMessages } from "../provider/utils.js";
import type { SessionKnowledgeOptions } from "../types/knowledge.js";
import type { SessionExternalCacheOptions } from "../types/external-cache.js";
import type { KnowledgeService } from "../knowledge/knowledge-service.js";
import type { ExternalCacheService } from "../knowledge/external-cache-service.js";
import { stripWebCacheBlock } from "../knowledge/external-cache-extractor.js";
import {
  DEFAULT_MEMORY_DEFAULTS, type MemoryKind, type MemoryRecord,
  type MemoryRetrievalOptions, type ResolvedSessionTags,
  type ScoredMemory, type SessionMemoryOptions, type SessionMemorySource,
} from "../types/memory.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import { stripMemoryBlock } from "../memory/memory-stream-filter.js";
import { resolveSessionTags } from "../memory/tag-utils.js";
import { mergeToolSpecs, type ToolRegistry } from "../tools/tool-registry.js";
import {
  estimatePromptTokens,
  executeToolCallsBatch,
  findReadOnlyKnowledgeToolName,
  looksLikeKnowledgeRefusal,
  prepareTools,
  rollbackLastTurn,
} from "./session-helpers.js";
import { SessionStream } from "./session-stream.js";
import {
  acquireSessionLock, clearCommittedSessionVersion,
  getCommittedSessionVersion, setCommittedSessionVersion,
} from "./session-locks.js";
import {
  buildMemorySnapshot, getEffectiveBoundaryTags, getEffectiveExtractMode,
  getEffectiveMemoryHooks, mergeMemorySources, runPostTurnMemoryExtraction,
} from "./session-memory.js";
import { buildTurnRequest, normalizeMessageInput } from "./session-turn.js";
import { runChatJson, type SessionStateSnapshot } from "./session-json.js";
import { openChatStream } from "./session-streaming.js";
import { exportSessionData } from "./session-export.js";

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    if (reason.name !== "AbortError") {
      const err = new Error(reason.message || "The operation was aborted");
      err.name = "AbortError";
      return err;
    }
    return reason;
  }
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

export interface SessionContextBuilder {
  buildContext(
    session: SessionData,
    provider: IProvider,
    options?: {
      signal?: AbortSignal;
      reservedSystemTokens?: number;
      systemOverride?: string;
    }
  ): Promise<{ system?: string; messages: ChatMessage[]; compacted: boolean }>;
  recordActualUsage?(
    estimatedPromptTokens: number,
    actualPromptTokens: number,
    sessionKey?: string
  ): void;
}

/**
 * Session manages conversational state, persistence, and interactions for a single user/session.
 */
export class Session {
  /**
   * Clears the process-local committed-version marker for a deleted session so any retained
   * `Session` handles immediately recognize the deletion on next operation.
   */
  static clearCachedVersion(storage: IStorage, userId: string, sessionId: string): void {
    clearCommittedSessionVersion(storage, userId, sessionId);
  }

  public readonly userId: string;
  public readonly sessionId: string;
  private storage: IStorage;
  private provider: IProvider;
  private contextBuilder?: SessionContextBuilder;
  private initialSystem?: string;
  private initialMetadata?: Record<string, unknown>;
  private explicitPinnedTarget?: number | string | EndpointTarget;
  private pinSessionOption?: boolean;
  private defaultReasoning?: ReasoningSetting;
  private defaultCacheControl?: boolean;
  private defaultTools?: ToolSpec[];
  private toolRegistry?: ToolRegistry;
  private inheritClientTools: boolean;
  private defaultMaxToolRounds: number;
  private defaultParallelToolCalls: boolean;
  private defaultToolTimeoutMs?: number;
  private optimisticLocking: boolean;
  private defaultPersistToolsOnError: boolean;
  private loadedVersion?: number;
  private hooks?: AIClientHooks;
  private logger?: Logger;
  private onSessionPersisted?: (data: SessionData) => void;
  private data?: SessionData;
  private knowledgeService?: KnowledgeService;
  private resolveKnowledgeService?: () => KnowledgeService;
  private sessionKnowledgeOptions?: SessionKnowledgeOptions;
  private externalCache?: ExternalCacheService;
  private sessionWebCacheOptions?: SessionExternalCacheOptions;
  private memoryManager?: MemoryManager;
  private resolveMemoryManager?: () => MemoryManager;
  private sessionMemoryOptions?: SessionMemoryOptions;
  private resolvedMemoryTags?: ResolvedSessionTags;
  private sessionMemorySources: SessionMemorySource[] = [];
  private pendingMemoryOps = new Set<Promise<void>>();

  private acquireLock<T>(fn: () => Promise<T>): Promise<T> {
    return acquireSessionLock(this.storage, this.userId, this.sessionId, fn);
  }

  private async persistSession(data: SessionData): Promise<void> {
    if (this.optimisticLocking && typeof this.storage.compareAndSwapSession === "function") {
      const expected = this.loadedVersion ?? 0;
      const nextVersion = expected + 1;
      data.version = nextVersion;
      try {
        await this.storage.compareAndSwapSession(data, expected);
        this.loadedVersion = nextVersion;
        setCommittedSessionVersion(this.storage, this.userId, this.sessionId, nextVersion);
      } catch (err) {
        data.version = expected;
        if (err instanceof ConflictError) {
          // Discard stale local snapshot so the next operation reloads fresh persisted state
          this.data = undefined;
          this.loadedVersion = undefined;
          if (err.actualVersion !== undefined) {
            setCommittedSessionVersion(this.storage, this.userId, this.sessionId, err.actualVersion);
          }
        }
        throw err;
      }
      return;
    }

    await this.storage.saveSession(data);
    const nextVersion = typeof data.version === "number" ? data.version : (this.loadedVersion ?? 0);
    this.loadedVersion = nextVersion;
    setCommittedSessionVersion(this.storage, this.userId, this.sessionId, nextVersion);
  }

  private snapshotState(data: SessionData): SessionStateSnapshot {
    return {
      messageCount: data.messages.length,
      summary: data.summary,
      compactedMessageCount: data.compactedMessageCount,
      lastCompactedMessageId: data.lastCompactedMessageId,
      pinnedTarget: data.pinnedTarget ? { ...data.pinnedTarget } : undefined,
      updatedAt: data.updatedAt,
    };
  }

  private restoreState(data: SessionData, snap: SessionStateSnapshot): void {
    data.messages.length = snap.messageCount;
    data.summary = snap.summary;
    data.compactedMessageCount = snap.compactedMessageCount;
    data.lastCompactedMessageId = snap.lastCompactedMessageId;
    data.pinnedTarget = snap.pinnedTarget;
    data.updatedAt = snap.updatedAt;
  }

  constructor(options: {
    userId: string;
    sessionId: string;
    system?: string;
    knowledge?: SessionKnowledgeOptions;
    knowledgeService?: KnowledgeService;
    resolveKnowledgeService?: () => KnowledgeService;
    webCache?: boolean | SessionExternalCacheOptions;
    externalCache?: ExternalCacheService;
    metadata?: Record<string, unknown>;
    pinnedTarget?: number | string | EndpointTarget;
    pinSession?: boolean;
    reasoning?: ReasoningSetting;
    cacheControl?: boolean;
    memory?: boolean | string[] | SessionMemoryOptions;
    memorySources?: SessionMemorySource[];
    memoryManager?: MemoryManager;
    resolveMemoryManager?: () => MemoryManager;
    tools?: ToolSpec[];
    toolRegistry?: ToolRegistry;
    inheritClientTools?: boolean;
    maxToolRounds?: number;
    parallelToolCalls?: boolean;
    toolTimeoutMs?: number;
    optimisticLocking?: boolean;
    persistToolsOnError?: boolean;
    hooks?: AIClientHooks;
    logger?: Logger;
    onSessionPersisted?: (data: SessionData) => void;
    storage: IStorage;
    provider: IProvider;
    contextBuilder?: SessionContextBuilder;
    initialData?: SessionData;
  }) {
    if (!options.userId || !options.sessionId) {
      throw new InvalidRequestError("Session requires non-empty userId and sessionId");
    }
    this.userId = options.userId;
    this.sessionId = options.sessionId;
    this.initialMetadata = options.metadata;
    this.explicitPinnedTarget = options.pinnedTarget;
    this.pinSessionOption = options.pinSession;
    this.defaultReasoning = options.reasoning;
    this.defaultCacheControl = options.cacheControl;
    this.defaultTools = options.tools;
    this.toolRegistry = options.toolRegistry;
    this.inheritClientTools = options.inheritClientTools ?? true;
    this.defaultMaxToolRounds = options.maxToolRounds ?? 5;
    this.defaultParallelToolCalls = options.parallelToolCalls ?? true;
    this.defaultToolTimeoutMs = options.toolTimeoutMs;
    this.optimisticLocking = options.optimisticLocking ?? true;
    this.defaultPersistToolsOnError = options.persistToolsOnError ?? true;
    this.hooks = options.hooks;
    this.logger = options.logger;
    this.onSessionPersisted = options.onSessionPersisted;
    this.storage = options.storage;
    this.provider = options.provider;
    this.contextBuilder = options.contextBuilder;
    this.knowledgeService = options.knowledgeService;
    this.resolveKnowledgeService = options.resolveKnowledgeService;
    this.sessionKnowledgeOptions = options.knowledge;
    this.externalCache = options.externalCache ?? options.knowledgeService?.cache;
    this.resolveMemoryManager = options.resolveMemoryManager;
    if (options.webCache) {
      const normalizedWebCache: SessionExternalCacheOptions =
        options.webCache === true
          ? { enabled: true }
          : { enabled: options.webCache.enabled !== false, ...options.webCache };
      if (normalizedWebCache.enabled !== false) {
        this.sessionWebCacheOptions = normalizedWebCache;
      }
    }
    if (typeof options.system === "string") {
      this.initialSystem = options.system;
    }

    const memOptsInput: SessionMemoryOptions | undefined =
      options.memory && options.memory !== true && !Array.isArray(options.memory)
        ? options.memory
        : undefined;
    const restoredSources = options.initialData?.memoryConfig?.memorySources;
    this.sessionMemorySources = mergeMemorySources(
      restoredSources,
      mergeMemorySources(memOptsInput?.memorySources, options.memorySources)
    );
    const wantsSessionMemory =
      Boolean(options.memory) &&
      (options.memory === true ||
        Array.isArray(options.memory) ||
        (memOptsInput !== undefined && memOptsInput.enabled !== false));
    if (this.sessionMemorySources.length > 0) {
      this.memoryManager = options.memoryManager ?? this.resolveMemoryManager?.();
    } else if (wantsSessionMemory && options.memoryManager) {
      this.memoryManager = options.memoryManager;
    }

    // Validate initial memory sources immediately (fail fast on cross-user private tags)
    if (this.sessionMemorySources.length > 0) {
      const maxTags =
        memOptsInput?.security?.maxTagsPerSession ??
        this.memoryManager?.config.security?.maxTagsPerSession ??
        DEFAULT_MEMORY_DEFAULTS.maxTagsPerSession;
      for (const src of this.sessionMemorySources) {
        resolveSessionTags(this.userId, {
          readTags: src.readTags,
          writeTags: [],
          allowSharedWrite: false,
          maxTags,
        });
      }
    }

    // Configure persistent memory if enabled on this session
    if (wantsSessionMemory && this.memoryManager && options.memory) {
      const memOpts: SessionMemoryOptions =
        options.memory === true
          ? { enabled: true }
          : Array.isArray(options.memory)
            ? { enabled: true, tags: options.memory }
            : { enabled: memOptsInput?.enabled !== false, ...memOptsInput };

      if (memOpts.enabled !== false) {
        const allowSharedWrite =
          memOpts.allowSharedWrite ??
          memOpts.security?.allowSharedWrite ??
          this.memoryManager.config.security?.allowSharedWrite ??
          DEFAULT_MEMORY_DEFAULTS.allowSharedWrite;
        const maxTags =
          memOpts.security?.maxTagsPerSession ??
          this.memoryManager.config.security?.maxTagsPerSession ??
          DEFAULT_MEMORY_DEFAULTS.maxTagsPerSession;

        this.resolvedMemoryTags = resolveSessionTags(this.userId, {
          tags: memOpts.tags,
          readTags: memOpts.readTags,
          writeTags: memOpts.writeTags,
          defaultTags: this.memoryManager.config.defaultTags,
          allowSharedWrite,
          maxTags,
        });
        this.sessionMemoryOptions = { ...memOpts, allowSharedWrite };
      }
    }

    if (this.explicitPinnedTarget !== undefined) {
      const lb = this.getUnderlyingLoadBalancedProvider();
      if (lb) {
        try {
          lb.pinSession(this.sessionId, this.explicitPinnedTarget, this.userId);
        } catch {
          // Gracefully ignore if target not found yet
        }
      }
    }

    if (options.initialData) {
      this.data = options.initialData;
      this.loadedVersion = options.initialData.version ?? 0;
      const committed = getCommittedSessionVersion(this.storage, this.userId, this.sessionId);
      if (committed === undefined || this.loadedVersion > committed) {
        setCommittedSessionVersion(this.storage, this.userId, this.sessionId, this.loadedVersion);
      }
    }
  }

  /** Helper to unwrap underlying LoadBalancedProvider across proxy wrappers (like CachedProvider). */
  private getUnderlyingLoadBalancedProvider(): LoadBalancedProvider | undefined {
    let cur: unknown = this.provider;
    while (cur && typeof cur === "object") {
      if (cur instanceof LoadBalancedProvider) return cur;
      const wrapper = cur as { getUnderlyingProvider?: () => unknown };
      if (typeof wrapper.getUnderlyingProvider === "function") cur = wrapper.getUnderlyingProvider();
      else break;
    }
    return undefined;
  }

  private generateId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  /** Ensures the session data is loaded from storage or initialized. */
  private async ensureLoaded(): Promise<SessionData> {
    const committedVersion = getCommittedSessionVersion(this.storage, this.userId, this.sessionId);
    if (this.data && committedVersion !== undefined && (this.loadedVersion ?? 0) === committedVersion) {
      return this.data;
    }

    const existing = await this.storage.loadSession(this.userId, this.sessionId);
    if (existing) {
      this.data = existing;
      this.loadedVersion = existing.version ?? 0;
      if (committedVersion === undefined || this.loadedVersion > committedVersion) {
        setCommittedSessionVersion(this.storage, this.userId, this.sessionId, this.loadedVersion);
      }

      const needsSystem = Boolean(this.initialSystem && !this.data.systemContext);
      const memSnapshot = buildMemorySnapshot(this.sessionMemoryOptions, this.sessionMemorySources);
      const needsMemory = Boolean(memSnapshot && !this.data.memoryConfig);
      if (needsSystem || needsMemory) {
        const prevSystem = this.data.systemContext;
        const prevMemory = this.data.memoryConfig;
        const prevUpdatedAt = this.data.updatedAt;
        if (needsSystem) this.data.systemContext = this.initialSystem;
        if (needsMemory) this.data.memoryConfig = memSnapshot;
        this.data.updatedAt = Date.now();
        try {
          await this.persistSession(this.data);
        } catch (err) {
          this.data.systemContext = prevSystem;
          this.data.memoryConfig = prevMemory;
          this.data.updatedAt = prevUpdatedAt;
          throw err;
        }
      }

      // Re-activate previously pinned target from persistent session data if not explicitly set
      if (this.data.pinnedTarget && this.explicitPinnedTarget === undefined) {
        const lb = this.getUnderlyingLoadBalancedProvider();
        const matcher =
          this.data.pinnedTarget.index !== undefined
            ? this.data.pinnedTarget.index
            : this.data.pinnedTarget.baseUrl;
        if (lb && matcher !== undefined) {
          try {
            lb.pinSession(this.sessionId, matcher, this.userId);
          } catch {
            // Ignore if previously pinned target is no longer configured
          }
        }
      }
      return this.data;
    }

    const now = Date.now();
    this.loadedVersion = 0;
    const newData: SessionData = {
      userId: this.userId, sessionId: this.sessionId, systemContext: this.initialSystem,
      messages: [], summary: undefined,
      metadata: this.initialMetadata ? { ...this.initialMetadata } : {},
      memoryConfig: buildMemorySnapshot(this.sessionMemoryOptions, this.sessionMemorySources),
      createdAt: now, updatedAt: now,
    };
    try {
      await this.persistSession(newData);
    } catch (err) {
      this.loadedVersion = undefined;
      throw err;
    }
    this.data = newData;
    return this.data;
  }

  private runPostTurnMemoryExtraction(params: {
    userMessage: Message; assistantRawText?: string; extractedJsonText?: string | null; truncated?: boolean;
  }): Promise<void> {
    return runPostTurnMemoryExtraction({
      userId: this.userId, sessionId: this.sessionId,
      memoryManager: this.memoryManager, sessionMemoryOptions: this.sessionMemoryOptions,
      resolvedMemoryTags: this.resolvedMemoryTags, pendingMemoryOps: this.pendingMemoryOps,
      ...params,
    });
  }

  /** Builds the provider request messages and system prompt for a single turn. */
  private buildTurnRequest(
    sessionData: SessionData,
    userMessage: Message,
    options?: SessionChatOptions,
    extra?: { skipInlineMemoryPrompt?: boolean }
  ) {
    const activeMemorySources = mergeMemorySources(
      this.sessionMemorySources,
      options?.extraMemorySources
    );
    const activeMemoryManager =
      this.memoryManager ??
      (activeMemorySources.length > 0 && this.resolveMemoryManager
        ? (this.memoryManager = this.resolveMemoryManager())
        : undefined);
    const hasExtraKnowledge = Boolean(
      options?.extraKnowledge &&
        (Boolean(options.extraKnowledge.autoRoute) ||
          (options.extraKnowledge.kbs && options.extraKnowledge.kbs.length > 0) ||
          (options.extraKnowledge.readTags && options.extraKnowledge.readTags.length > 0) ||
          (options.extraKnowledge.tags && options.extraKnowledge.tags.length > 0))
    );
    const activeKnowledgeService =
      this.knowledgeService ??
      (hasExtraKnowledge && this.resolveKnowledgeService
        ? (this.knowledgeService = this.resolveKnowledgeService())
        : undefined);

    return buildTurnRequest({
      userId: this.userId, sessionId: this.sessionId, sessionData, userMessage,
      provider: this.provider, knowledgeService: activeKnowledgeService,
      sessionKnowledgeOptions: this.sessionKnowledgeOptions,
      externalCache: this.externalCache,
      sessionWebCacheOptions: this.sessionWebCacheOptions,
      contextBuilder: this.contextBuilder,
      memoryManager: activeMemoryManager, sessionMemoryOptions: this.sessionMemoryOptions,
      resolvedMemoryTags: this.resolvedMemoryTags,
      sessionMemorySources: activeMemorySources.length > 0 ? activeMemorySources : undefined,
      hooks: this.hooks, options,
      skipInlineMemoryPrompt: extra?.skipInlineMemoryPrompt,
    });
  }

  private async resolveEffectiveTools(overrideTools?: ToolSpec[]): Promise<ToolSpec[] | undefined> {
    if (overrideTools !== undefined) {
      return overrideTools;
    }
    if (!this.inheritClientTools || !this.toolRegistry) {
      return this.defaultTools;
    }
    if (this.toolRegistry.hasPendingMcp) {
      await this.toolRegistry.ready();
    }
    return mergeToolSpecs(this.toolRegistry.getTools(), this.defaultTools);
  }

  private getExecutionDeps() {
    return {
      userId: this.userId,
      sessionId: this.sessionId,
      storage: this.storage,
      provider: this.provider,
      hooks: this.hooks,
      logger: this.logger,
      explicitPinnedTarget: this.explicitPinnedTarget,
      pinSessionOption: this.pinSessionOption,
      defaultReasoning: this.defaultReasoning,
      defaultCacheControl: this.defaultCacheControl,
      defaultTools: this.defaultTools,
      resolveTools: (overrideTools?: ToolSpec[]) => this.resolveEffectiveTools(overrideTools),
      defaultMaxToolRounds: this.defaultMaxToolRounds,
      defaultParallelToolCalls: this.defaultParallelToolCalls,
      defaultToolTimeoutMs: this.defaultToolTimeoutMs,
      defaultPersistToolsOnError: this.defaultPersistToolsOnError,
      memoryManager: this.memoryManager,
      sessionMemoryOptions: this.sessionMemoryOptions,
      resolvedMemoryTags: this.resolvedMemoryTags,
      externalCache: this.externalCache,
      sessionWebCacheOptions: this.sessionWebCacheOptions,
      acquireLock: <T>(fn: () => Promise<T>) => this.acquireLock(fn),
      generateId: this.generateId.bind(this),
      ensureLoaded: this.ensureLoaded.bind(this),
      getLoadedData: () => this.data,
      getLoadedVersion: () => this.loadedVersion,
      snapshotState: this.snapshotState.bind(this),
      restoreState: this.restoreState.bind(this),
      persistSession: this.persistSession.bind(this),
      buildTurnRequest: this.buildTurnRequest.bind(this),
      runPostTurnMemoryExtraction: this.runPostTurnMemoryExtraction.bind(this),
      onSessionPersisted: this.onSessionPersisted,
      recordActualUsage: (estimatedPromptTokens: number, actualPromptTokens: number) => {
        this.contextBuilder?.recordActualUsage?.(
          estimatedPromptTokens,
          actualPromptTokens,
          `${this.userId}\0${this.sessionId}`
        );
      },
    };
  }

  /**
   * Send a chat message, invoke the provider, automatically execute tool calls (when handlers are provided),
   * persist the conversation, and return the result.
   */
  async chat(input: MessageInput, options?: SessionChatOptions): Promise<SessionChatResult> {
    return this.acquireLock(async () => {
      const requestId = this.generateId();
      const startedAt = Date.now();
      const sessionData = await this.ensureLoaded();
      const snapshot = this.snapshotState(sessionData);

      const effectiveTools = await this.resolveEffectiveTools(options?.tools);
      const { toolDefs, toolMap } = prepareTools(effectiveTools);
      const maxToolRounds = Math.max(0, options?.maxToolRounds ?? this.defaultMaxToolRounds);
      const parallelToolCalls = options?.parallelToolCalls ?? this.defaultParallelToolCalls;
      const toolTimeoutMs = options?.toolTimeoutMs ?? this.defaultToolTimeoutMs;
      const effectiveReasoning = options?.reasoning ?? this.defaultReasoning;
      const effectiveCacheControl = options?.cacheControl ?? this.defaultCacheControl;

      let toolRounds = 0;
      let totalToolCalls = 0;
      let didKnowledgeRefusalRetry = false;
      const readOnlyKbToolName = findReadOnlyKnowledgeToolName(toolMap);
      let requestStarted = false;
      let persistAttempted = false;
      let userMessage!: Message;
      let compacted = false;
      let response;

      try {
        userMessage = normalizeMessageInput(input, this.generateId());
        sessionData.messages.push(userMessage);
        sessionData.updatedAt = Date.now();

        const turn = await this.buildTurnRequest(sessionData, userMessage, options);
        compacted = turn.compacted;

        requestStarted = true;
        safeInvokeHook(this.hooks?.onRequestStart, {
          requestId,
          userId: this.userId,
          sessionId: this.sessionId,
          protocol: this.provider.protocol,
          streaming: false,
          messageCount: turn.requestMessages.length,
        });

        const loopMessages: ChatMessage[] = [...turn.requestMessages];
        const accumulatedSearchEvents = new Map<string, StreamSearchEvent>();
        const accumulatedCitations = new Map<string, SourceCitation>();

        const hasExecutableTool = Array.from(toolMap.values()).some(
          (t) => typeof t.execute === "function"
        );

        while (true) {
          // Once maxToolRounds executable batches have completed, force a final synthesis reply
          // with toolChoice: "none" (keeping `tools` for protocol history validity).
          const roundToolChoice =
            didKnowledgeRefusalRetry && toolRounds === 0 && readOnlyKbToolName
              ? { name: readOnlyKbToolName }
              : toolRounds === 0 || options?.toolChoice === "none"
                ? options?.toolChoice
                : toolRounds >= maxToolRounds && maxToolRounds > 0 && hasExecutableTool
                  ? "none"
                  : "auto";

          response = await this.provider.chat({
            messages: loopMessages,
            system: turn.systemPrompt,
            temperature: options?.temperature,
            maxTokens: options?.maxTokens,
            signal: options?.signal,
            tools: toolDefs,
            // Only enforce forced toolChoice on the initial round so the model can answer after receiving tool results
            toolChoice: roundToolChoice,
            customOptions: turn.customOptions,
            sessionId: this.sessionId,
            userId: this.userId,
            pinnedTarget: this.explicitPinnedTarget,
            pinSession: this.pinSessionOption,
            reasoning: effectiveReasoning,
            cacheControl: effectiveCacheControl,
          });

          if (response.searchEvents?.length) {
            for (const ev of response.searchEvents) {
              if (!ev?.callId) continue;
              const prevEv = accumulatedSearchEvents.get(ev.callId);
              if (!prevEv) {
                accumulatedSearchEvents.set(ev.callId, { ...ev });
              } else {
                const mergedQueries = Array.from(
                  new Set([
                    ...(prevEv.queries ?? (prevEv.query ? [prevEv.query] : [])),
                    ...(ev.queries ?? (ev.query ? [ev.query] : [])),
                  ])
                );
                const mergedSources = new Map<string, { url: string; title?: string }>();
                for (const s of [...(prevEv.sources ?? []), ...(ev.sources ?? [])]) {
                  if (s?.url) mergedSources.set(s.url, s);
                }
                accumulatedSearchEvents.set(ev.callId, {
                  ...prevEv,
                  ...ev,
                  ...(mergedQueries.length > 0 ? { query: mergedQueries[0], queries: mergedQueries } : {}),
                  ...(mergedSources.size > 0 ? { sources: Array.from(mergedSources.values()) } : {}),
                });
              }
            }
          }
          if (response.citations?.length) {
            for (const cit of response.citations) {
              if (cit?.url && !accumulatedCitations.has(cit.url)) {
                accumulatedCitations.set(cit.url, cit);
              }
            }
          }

          const requestedCalls = response.toolCalls;
          const canExecute =
            requestedCalls &&
            requestedCalls.length > 0 &&
            toolRounds < maxToolRounds &&
            requestedCalls.some((tc) => typeof toolMap.get(tc.name)?.execute === "function");

          // If a lightweight model prematurely says it "cannot look up" or "lacks access" without
          // calling the read-only knowledge tool, automatically retry round 0 ONCE forcing it.
          if (
            !canExecute &&
            !didKnowledgeRefusalRetry &&
            toolRounds === 0 &&
            maxToolRounds > 0 &&
            readOnlyKbToolName &&
            (options?.toolChoice === undefined || options?.toolChoice === "auto") &&
            (!requestedCalls || requestedCalls.length === 0) &&
            looksLikeKnowledgeRefusal(response.content)
          ) {
            didKnowledgeRefusalRetry = true;
            continue;
          }

          if (!canExecute || !requestedCalls) break;

          toolRounds++;
          totalToolCalls += requestedCalls.length;

          // Record assistant tool-call message in both loop context and persisted session history
          sessionData.messages.push({
            id: this.generateId(),
            role: "assistant",
            content: response.content,
            toolCalls: requestedCalls,
            createdAt: Date.now(),
          });
          loopMessages.push({
            role: "assistant",
            content: response.content,
            toolCalls: requestedCalls,
          });

          if (options?.signal?.aborted) throw createAbortError(options.signal);
          const batchResults = await executeToolCallsBatch({
            calls: requestedCalls,
            toolMap,
            round: toolRounds,
            userId: this.userId,
            sessionId: this.sessionId,
            parallel: parallelToolCalls,
            timeoutMs: toolTimeoutMs,
            signal: options?.signal,
            externalCache: this.externalCache,
            hooks: this.hooks,
            logger: this.logger,
          });
          for (const res of batchResults) {
            sessionData.messages.push({
              id: this.generateId(),
              role: "tool",
              toolCallId: res.call.id,
              name: res.call.name,
              content: res.serialized,
              createdAt: Date.now(),
            });
            loopMessages.push({
              role: "tool",
              toolCallId: res.call.id,
              name: res.call.name,
              content: res.serialized,
            });
          }
        }

        let cleanContent = response.content;
        let extractedJson: string | null = null;
        let truncated = false;
        if (
          this.memoryManager &&
          this.resolvedMemoryTags &&
          getEffectiveExtractMode(this.memoryManager, this.sessionMemoryOptions) === "inline"
        ) {
          const stripped = stripMemoryBlock(
            cleanContent,
            getEffectiveBoundaryTags(this.memoryManager, this.sessionMemoryOptions)
          );
          cleanContent = stripped.cleanText;
          extractedJson = stripped.capturedJson;
          truncated = stripped.truncated;
        }

        let webCacheJson: string | null = null;
        let webCacheTruncated = false;
        const useWebCacheExtract = Boolean(
          this.externalCache &&
            this.sessionWebCacheOptions &&
            this.sessionWebCacheOptions.enabled !== false &&
            this.sessionWebCacheOptions.inlineExtract !== false
        );
        if (useWebCacheExtract) {
          const strippedWeb = stripWebCacheBlock(
            cleanContent,
            this.sessionWebCacheOptions?.boundaryTags
          );
          cleanContent = strippedWeb.cleanText;
          webCacheJson = strippedWeb.capturedJson;
          webCacheTruncated = strippedWeb.truncated;
        }

        // If auto-execution exited because maxToolRounds was reached while the model still
        // requested executable tools, strip unexecuted toolCalls from the persisted copy so
        // the next turn never fails with dangling assistant(toolCalls) lacking role:"tool" results.
        const hitMaxToolRounds = Boolean(
          response.toolCalls &&
          response.toolCalls.length > 0 &&
          toolRounds >= maxToolRounds &&
          maxToolRounds > 0 &&
          response.toolCalls.some((tc) => typeof toolMap.get(tc.name)?.execute === "function")
        );

        const assistantMessage: Message = {
          id: this.generateId(),
          role: "assistant",
          content: cleanContent,
          toolCalls: hitMaxToolRounds ? undefined : response.toolCalls,
          createdAt: Date.now(),
        };
        sessionData.messages.push(assistantMessage);
        sessionData.updatedAt = Date.now();
        if (response.target) {
          sessionData.pinnedTarget = {
            index: response.target.index,
            baseUrl: response.target.baseUrl,
            protocol: response.target.protocol,
            model: response.target.model,
          };
        }

        persistAttempted = true;
        await this.persistSession(sessionData);

        try {
          this.onSessionPersisted?.(sessionData);
        } catch {
          // fail-open recall indexing hook
        }

        if (response.usage?.promptTokens && typeof this.contextBuilder?.recordActualUsage === "function") {
          this.contextBuilder.recordActualUsage(
            estimatePromptTokens(turn.systemPrompt, loopMessages),
            response.usage.promptTokens,
            `${this.userId}\0${this.sessionId}`
          );
        }

        if (this.memoryManager && this.resolvedMemoryTags) {
          await this.runPostTurnMemoryExtraction({
            userMessage,
            assistantRawText: cleanContent,
            extractedJsonText: extractedJson,
            truncated,
          });
        }

        const finalSearchEvents =
          accumulatedSearchEvents.size > 0
            ? Array.from(accumulatedSearchEvents.values())
            : undefined;
        const finalCitations =
          accumulatedCitations.size > 0
            ? Array.from(accumulatedCitations.values())
            : undefined;

        if (this.externalCache && useWebCacheExtract && webCacheJson && !webCacheTruncated) {
          this.externalCache.saveWebSearchResult({
            capturedJson: webCacheJson,
            truncated: false,
            userQuery:
              typeof userMessage.content === "string"
                ? userMessage.content
                : JSON.stringify(userMessage.content),
            searchEvents: finalSearchEvents,
            citations: finalCitations,
            ttlOverrides: this.sessionWebCacheOptions?.ttlOverrides,
          });
        }

        const cached = Boolean(response.cached ?? (response.raw as Record<string, unknown> | undefined)?.cached);
        safeInvokeHook(this.hooks?.onRequestEnd, {
          requestId,
          userId: this.userId,
          sessionId: this.sessionId,
          protocol: this.provider.protocol,
          streaming: false,
          durationMs: Date.now() - startedAt,
          usage: response.usage,
          cached,
          compacted,
          target: response.target,
          toolCallCount: totalToolCalls,
        });

        return {
          message: assistantMessage,
          content: cleanContent,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls,
          toolRounds: toolRounds > 0 ? toolRounds : undefined,
          stopReason: response.stopReason,
          ...(finalSearchEvents ? { searchEvents: finalSearchEvents } : {}),
          ...(finalCitations ? { citations: finalCitations } : {}),
          usage: response.usage,
          compacted,
          cached,
          target: response.target,
          raw: response.raw,
        };
      } catch (err) {
        const shouldPersistTools =
          toolRounds > 0 && (options?.persistToolsOnError ?? this.defaultPersistToolsOnError);
        if (err instanceof ConflictError) {
          // persistSession() already cleared this.data and this.loadedVersion
        } else if (persistAttempted) {
          if (shouldPersistTools) {
            // Force reload on next operation so local cache cannot drift from persisted state
            this.data = undefined;
            this.loadedVersion = undefined;
          } else {
            this.restoreState(sessionData, snapshot);
          }
        } else if (shouldPersistTools) {
          sessionData.messages = sanitizeUnmatchedToolMessages(sessionData.messages);
          sessionData.updatedAt = Date.now();
          await this.persistSession(sessionData).catch((persistErr) => {
            this.logger?.warn?.("Failed to persist partial tool-calling turn after error", {
              sessionId: this.sessionId,
              error: persistErr instanceof Error ? persistErr.message : String(persistErr),
            });
            if (!(persistErr instanceof ConflictError)) {
              this.data = undefined;
              this.loadedVersion = undefined;
            }
          });
        } else {
          this.restoreState(sessionData, snapshot);
        }

        if (requestStarted) {
          safeInvokeHook(this.hooks?.onRequestError, {
            requestId,
            userId: this.userId,
            sessionId: this.sessionId,
            protocol: this.provider.protocol,
            streaming: false,
            durationMs: Date.now() - startedAt,
            error: err,
          });
        }
        throw err;
      }
    });
  }

  /**
   * Send a chat message expecting a structured JSON value response.
   * Performs tolerant JSON extraction (markdown fence stripping / outer brace or bracket recovery),
   * optional runtime validation (e.g. Zod `schema.parse`), and bounded corrective retries.
   *
   * JSON schema instructions and failed retry turns are kept ephemeral so persisted session
   * history stays clean (and rolled back completely if all attempts fail).
   */
  async chatJson<T = Record<string, unknown>>(
    input: MessageInput,
    options?: SessionJsonOptions<T>
  ): Promise<SessionJsonResult<T>> {
    return runChatJson(this.getExecutionDeps(), input, options);
  }

  /**
   * Stream a chat response. Collects and persists the full assistant message upon completion.
   * Ensures early consumer cancellation (`break`/`return`) cleanly rolls back or persists partial state
   * and prevents concurrent turns from interleaving on the same session.
   */
  async chatStream(
    input: MessageInput,
    options?: SessionChatOptions
  ): Promise<AsyncIterable<ProviderChunkResponse>> {
    const { rawStream } = await openChatStream(this.getExecutionDeps(), input, options);
    return rawStream;
  }

  /**
   * Stream a chat response returning an ergonomic SessionStream wrapper.
   * SessionStream provides .text(), .reasoning(), .onText(), .onReasoning(), .toReadableStream(), and .pipeToResponse().
   */
  async stream(input: MessageInput, options?: SessionChatOptions): Promise<SessionStream> {
    const { rawStream, cancelStream } = await openChatStream(this.getExecutionDeps(), input, options);
    return new SessionStream(rawStream, { onCancel: cancelStream });
  }

  /** Access attached KnowledgeService instance, if configured. */
  getKnowledgeService(): KnowledgeService | undefined {
    return this.knowledgeService;
  }

  /** Access attached MemoryManager instance, if memory is enabled for this session. */
  getMemoryManager(): MemoryManager | undefined {
    return this.memoryManager;
  }

  /**
   * Dynamically attaches (or replaces by `id`) an independent, strictly read-only memory source
   * mid-conversation (e.g., an entity/domain memory pool). Never modifies `writeTags`.
   */
  async addMemorySource(source: SessionMemorySource): Promise<SessionMemorySource> {
    if (!source?.id || !source.id.trim()) {
      throw new InvalidRequestError("SessionMemorySource requires a non-empty id");
    }
    if (!Array.isArray(source.readTags) || source.readTags.length === 0) {
      throw new InvalidRequestError("SessionMemorySource requires at least one readTag");
    }
    if (!this.memoryManager && this.resolveMemoryManager) {
      this.memoryManager = this.resolveMemoryManager();
    }
    if (!this.memoryManager) {
      throw new InvalidRequestError("Cannot attach memory source: no MemoryManager is configured on this session");
    }
    const maxTags =
      this.sessionMemoryOptions?.security?.maxTagsPerSession ??
      this.memoryManager.config.security?.maxTagsPerSession ??
      DEFAULT_MEMORY_DEFAULTS.maxTagsPerSession;
    // Enforce tenant isolation immediately (strictly read-only).
    resolveSessionTags(this.userId, {
      readTags: source.readTags,
      writeTags: [],
      allowSharedWrite: false,
      maxTags,
    });

    const copy: SessionMemorySource = {
      ...source,
      id: source.id.trim(),
      readTags: [...source.readTags],
      ...(source.retrieval ? { retrieval: { ...source.retrieval } } : {}),
    };

    return this.acquireLock(async () => {
      const idx = this.sessionMemorySources.findIndex((s) => s.id === copy.id);
      if (idx >= 0) {
        this.sessionMemorySources[idx] = copy;
      } else {
        this.sessionMemorySources.push(copy);
      }
      if (copy.persist) {
        const data = await this.ensureLoaded();
        data.memoryConfig = buildMemorySnapshot(this.sessionMemoryOptions, this.sessionMemorySources);
        data.updatedAt = Date.now();
        await this.persistSession(data);
      }
      return { ...copy, readTags: [...copy.readTags] };
    });
  }

  /** Removes a previously attached read-only memory source by `id`. */
  async removeMemorySource(id: string): Promise<boolean> {
    return this.acquireLock(async () => {
      const idx = this.sessionMemorySources.findIndex((s) => s.id === id);
      if (idx < 0) return false;
      const [removed] = this.sessionMemorySources.splice(idx, 1);
      if (removed?.persist) {
        const data = await this.ensureLoaded();
        data.memoryConfig = buildMemorySnapshot(this.sessionMemoryOptions, this.sessionMemorySources);
        data.updatedAt = Date.now();
        await this.persistSession(data);
      }
      return true;
    });
  }

  /** Returns a shallow clone of currently attached read-only memory sources. */
  listMemorySources(): SessionMemorySource[] {
    return this.sessionMemorySources.map((s) => ({
      ...s,
      readTags: [...s.readTags],
      ...(s.retrieval ? { retrieval: { ...s.retrieval } } : {}),
    }));
  }

  /**
   * Dynamically updates primary `readTags`/`writeTags` mid-conversation under the session's
   * `allowSharedWrite` and tenant-isolation guards.
   */
  async updateMemoryTags(patch: {
    addReadTags?: string[];
    removeReadTags?: string[];
    addWriteTags?: string[];
    removeWriteTags?: string[];
    persist?: boolean;
  }): Promise<ResolvedSessionTags> {
    if (!this.memoryManager && this.resolveMemoryManager) {
      this.memoryManager = this.resolveMemoryManager();
    }
    if (!this.memoryManager) {
      throw new InvalidRequestError("Persistent memory is not configured on this session");
    }
    const allowSharedWrite =
      this.sessionMemoryOptions?.allowSharedWrite ??
      this.sessionMemoryOptions?.security?.allowSharedWrite ??
      this.memoryManager.config.security?.allowSharedWrite ??
      DEFAULT_MEMORY_DEFAULTS.allowSharedWrite;
    const maxTags =
      this.sessionMemoryOptions?.security?.maxTagsPerSession ??
      this.memoryManager.config.security?.maxTagsPerSession ??
      DEFAULT_MEMORY_DEFAULTS.maxTagsPerSession;

    return this.acquireLock(async () => {
      const curRead = this.resolvedMemoryTags?.readTags.map((t) => `${t.scope}:${t.tag}`) ?? [];
      const curWrite = this.resolvedMemoryTags?.writeTags.map((t) => `${t.scope}:${t.tag}`) ?? [];

      const removeReadSet = new Set(patch.removeReadTags ?? []);
      const removeWriteSet = new Set(patch.removeWriteTags ?? []);
      const nextReadRaw = [
        ...curRead.filter((t) => !removeReadSet.has(t)),
        ...(patch.addReadTags ?? []),
      ];
      const nextWriteRaw = [
        ...curWrite.filter((t) => !removeWriteSet.has(t)),
        ...(patch.addWriteTags ?? []),
      ];

      const resolved = resolveSessionTags(this.userId, {
        readTags: nextReadRaw,
        writeTags: nextWriteRaw,
        allowSharedWrite,
        maxTags,
      });

      this.resolvedMemoryTags = resolved;
      this.sessionMemoryOptions = {
        ...(this.sessionMemoryOptions ?? { enabled: true }),
        enabled: true,
        readTags: resolved.readTags.map((t) => `${t.scope}:${t.tag}`),
        writeTags: resolved.writeTags.map((t) => `${t.scope}:${t.tag}`),
        allowSharedWrite,
      };
      if (patch.persist) {
        const data = await this.ensureLoaded();
        data.memoryConfig = buildMemorySnapshot(this.sessionMemoryOptions, this.sessionMemorySources);
        data.updatedAt = Date.now();
        await this.persistSession(data);
      }
      return resolved;
    });
  }

  /** Dynamically merges additional knowledge bases or scoped read tags into this session. */
  addKnowledge(patch: Partial<SessionKnowledgeOptions>): SessionKnowledgeOptions {
    if (!this.knowledgeService && this.resolveKnowledgeService) {
      this.knowledgeService = this.resolveKnowledgeService();
    }
    if (!this.knowledgeService) {
      throw new InvalidRequestError("Cannot attach knowledge: no KnowledgeService is configured on this session");
    }
    const base = this.sessionKnowledgeOptions ?? {};
    const dedupe = (a?: string[], b?: string[]): string[] | undefined => {
      const merged = Array.from(new Set([...(a ?? []), ...(b ?? [])]));
      return merged.length > 0 ? merged : undefined;
    };
    this.sessionKnowledgeOptions = {
      ...base,
      ...patch,
      kbs: dedupe(base.kbs, patch.kbs),
      readTags: dedupe(base.readTags ?? base.tags, patch.readTags ?? patch.tags),
    };
    return this.getKnowledgeOptions()!;
  }

  /** Dynamically removes specified knowledge bases or scoped read tags from this session. */
  removeKnowledge(patch: { kbs?: string[]; readTags?: string[]; tags?: string[] }): SessionKnowledgeOptions | undefined {
    if (!this.sessionKnowledgeOptions) return undefined;
    const dropKbs = new Set(patch.kbs ?? []);
    const dropTags = new Set([...(patch.readTags ?? []), ...(patch.tags ?? [])]);
    const nextKbs = this.sessionKnowledgeOptions.kbs?.filter((id) => !dropKbs.has(id));
    const baseTags = this.sessionKnowledgeOptions.readTags ?? this.sessionKnowledgeOptions.tags;
    const nextTags = baseTags?.filter((t) => !dropTags.has(t));
    this.sessionKnowledgeOptions = {
      ...this.sessionKnowledgeOptions,
      ...(nextKbs !== undefined ? { kbs: nextKbs.length > 0 ? nextKbs : undefined } : {}),
      ...(nextTags !== undefined ? { readTags: nextTags.length > 0 ? nextTags : undefined } : {}),
    };
    return this.getKnowledgeOptions();
  }

  /** Replaces or clears this session's knowledge options mid-conversation. */
  setKnowledge(options: SessionKnowledgeOptions | undefined): void {
    if (options && !this.knowledgeService && this.resolveKnowledgeService) {
      this.knowledgeService = this.resolveKnowledgeService();
    }
    if (options && !this.knowledgeService) {
      throw new InvalidRequestError("Cannot set knowledge: no KnowledgeService is configured on this session");
    }
    this.sessionKnowledgeOptions = options ? { ...options } : undefined;
  }

  /** Returns a shallow clone of this session's active knowledge options. */
  getKnowledgeOptions(): SessionKnowledgeOptions | undefined {
    if (!this.sessionKnowledgeOptions) return undefined;
    return {
      ...this.sessionKnowledgeOptions,
      ...(this.sessionKnowledgeOptions.kbs ? { kbs: [...this.sessionKnowledgeOptions.kbs] } : {}),
      ...(this.sessionKnowledgeOptions.readTags
        ? { readTags: [...this.sessionKnowledgeOptions.readTags] }
        : {}),
      ...(this.sessionKnowledgeOptions.tags ? { tags: [...this.sessionKnowledgeOptions.tags] } : {}),
    };
  }

  /** Manually persist a memory into this session's configured write tags (or explicit tags). */
  async remember(input: {
    summary: string;
    keywords?: string[];
    kind?: MemoryKind;
    importance?: number;
    pinned?: boolean;
    tags?: string[];
    supersedesHint?: string;
    metadata?: Record<string, unknown>;
    expiresAt?: number;
  }): Promise<MemoryRecord[]> {
    if (!this.memoryManager || !this.resolvedMemoryTags) {
      throw new InvalidRequestError("Persistent memory is not enabled on this session");
    }
    const targetTags = input.tags ?? this.resolvedMemoryTags.writeTags.map((t) => t.raw);
    return this.memoryManager.add({
      userId: this.userId,
      tags: targetTags,
      summary: input.summary,
      keywords: input.keywords,
      kind: input.kind,
      importance: input.importance,
      pinned: input.pinned,
      supersedesHint: input.supersedesHint,
      metadata: input.metadata,
      expiresAt: input.expiresAt,
      allowSharedWrite: this.sessionMemoryOptions?.allowSharedWrite,
    });
  }

  /** Manually retrieve memories relevant to `query` from this session's configured read tags. */
  async recall(query: string, options?: MemoryRetrievalOptions): Promise<ScoredMemory[]> {
    if (!this.memoryManager || !this.resolvedMemoryTags) return [];
    const res = await this.memoryManager.retriever.retrieve({
      query,
      readTags: this.resolvedMemoryTags.readTags,
      userId: this.userId,
      sessionId: this.sessionId,
      options: { ...this.sessionMemoryOptions?.retrieval, ...options },
      hooks: getEffectiveMemoryHooks(this.memoryManager, this.sessionMemoryOptions),
      recordHits: false,
    });
    return res.memories;
  }

  /** Waits for any in-flight memory extraction and persistence operations for this session. */
  async flushMemory(): Promise<void> {
    if (this.pendingMemoryOps.size > 0) {
      await Promise.allSettled(Array.from(this.pendingMemoryOps));
    }
    if (this.memoryManager) await this.memoryManager.flush();
  }

  /** Get the complete message history for this session. */
  async getHistory(): Promise<Message[]> {
    return structuredClone((await this.ensureLoaded()).messages);
  }

  /** Get the current compact summary, if any exists. */
  async getSummary(): Promise<string | undefined> {
    return (await this.ensureLoaded()).summary;
  }

  /** Get metadata associated with this session. */
  async getMetadata(): Promise<Record<string, unknown>> {
    return structuredClone((await this.ensureLoaded()).metadata ?? {});
  }

  /** Update metadata for this session. */
  async updateMetadata(metadata: Record<string, unknown>): Promise<void> {
    return this.acquireLock(async () => {
      const data = await this.ensureLoaded();
      data.metadata = { ...data.metadata, ...metadata };
      data.updatedAt = Date.now();
      await this.persistSession(data);
    });
  }

  /** Clear conversation history while retaining session identity and systemContext. */
  async clearHistory(): Promise<void> {
    return this.acquireLock(async () => {
      const data = await this.ensureLoaded();
      data.messages = [];
      data.summary = undefined;
      data.compactedMessageCount = undefined;
      data.lastCompactedMessageId = undefined;
      data.updatedAt = Date.now();
      await this.persistSession(data);
    });
  }

  /** Delete this session from storage. */
  async delete(): Promise<boolean> {
    return this.acquireLock(async () => {
      const deleted = await this.storage.deleteSession(this.userId, this.sessionId);
      this.unpinTarget();
      this.data = undefined;
      this.loadedVersion = undefined;
      clearCommittedSessionVersion(this.storage, this.userId, this.sessionId);
      return deleted;
    });
  }

  /** Return complete raw SessionData snapshot. */
  async getData(): Promise<SessionData> {
    return structuredClone(await this.ensureLoaded());
  }

  /** Force reload session data from storage, discarding in-memory cache. */
  async reload(): Promise<SessionData> {
    return this.acquireLock(async () => {
      this.data = undefined;
      this.loadedVersion = undefined;
      return this.ensureLoaded();
    });
  }

  /** Get pinned EndpointTarget object for this session, if currently bound to a LoadBalancedProvider. */
  getPinnedTarget(): EndpointTarget | undefined {
    return this.getUnderlyingLoadBalancedProvider()?.getPinnedTarget(this.sessionId, this.userId);
  }

  /** Get pinned target info (index, baseUrl, protocol, model) for this session. */
  getPinnedTargetInfo(): PinnedTargetInfo | undefined {
    const lb = this.getUnderlyingLoadBalancedProvider();
    if (lb) {
      const idx = lb.getPinnedTargetIndex(this.sessionId, this.userId);
      const target = lb.getPinnedTarget(this.sessionId, this.userId);
      if (target) {
        return { index: idx, baseUrl: target.baseUrl, protocol: target.protocol, model: target.model };
      }
    }
    return this.data?.pinnedTarget;
  }

  /** Explicitly pin this session to a specific API target index, URL, or EndpointTarget. */
  pinTarget(target: number | string | EndpointTarget): void {
    this.explicitPinnedTarget = target;
    const lb = this.getUnderlyingLoadBalancedProvider();
    if (!lb) return;
    lb.pinSession(this.sessionId, target, this.userId);
    const targetIdx = lb.findTargetIndex(target);
    const epTarget = targetIdx >= 0 ? lb.getTargets()[targetIdx] : undefined;
    if (this.data) {
      this.data.pinnedTarget = {
        index: targetIdx >= 0 ? targetIdx : undefined,
        baseUrl: epTarget ? epTarget.baseUrl : typeof target === "string" ? target : undefined,
        protocol: epTarget?.protocol,
        model: epTarget?.model,
      };
    }
  }

  /** Unpin this session, allowing dynamic load balancing to distribute subsequent requests. */
  unpinTarget(): void {
    this.explicitPinnedTarget = undefined;
    this.getUnderlyingLoadBalancedProvider()?.unpinSession(this.sessionId, this.userId);
    if (this.data) this.data.pinnedTarget = undefined;
  }

  /** Return total count of messages currently in history. */
  async getMessageCount(): Promise<number> {
    return (await this.ensureLoaded()).messages.length;
  }

  /**
   * Rollback the most recent conversation turn (undoes the last user message and assistant message).
   * Returns the popped messages, or null if no turns exist to rollback.
   */
  async rollback(): Promise<{ userMessage?: Message; assistantMessage?: Message } | null> {
    return this.acquireLock(async () => {
      const data = await this.ensureLoaded();
      const rolled = rollbackLastTurn(data.messages);
      if (!rolled) return null;

      if (data.messages.length === 0) {
        data.summary = undefined;
        data.compactedMessageCount = undefined;
        data.lastCompactedMessageId = undefined;
      } else if (
        typeof data.compactedMessageCount === "number" &&
        data.compactedMessageCount > data.messages.length
      ) {
        data.compactedMessageCount = data.messages.length;
        data.lastCompactedMessageId = data.messages[data.messages.length - 1].id;
      }

      data.updatedAt = Date.now();
      await this.persistSession(data);
      return { userMessage: rolled.userMessage, assistantMessage: rolled.assistantMessage };
    });
  }

  /**
   * Fork this session into a new independent session.
   * Optionally copies messages only up to `upToMessageIndex` (exclusive), enabling "retry from message #N".
   */
  async fork(newSessionId?: string, upToMessageIndex?: number): Promise<Session> {
    const { data, targetSessionId, forkedData } = await this.acquireLock(async () => {
      const current = await this.ensureLoaded();
      const targetId = newSessionId || `${this.sessionId}_fork_${Date.now()}`;
      const sliceMessages =
        upToMessageIndex !== undefined ? current.messages.slice(0, upToMessageIndex) : current.messages;

      const forked: SessionData = {
        userId: this.userId,
        sessionId: targetId,
        messages: structuredClone(sliceMessages),
        systemContext: current.systemContext,
        summary: upToMessageIndex === undefined ? current.summary : undefined,
        compactedMessageCount: upToMessageIndex === undefined ? current.compactedMessageCount : undefined,
        lastCompactedMessageId: upToMessageIndex === undefined ? current.lastCompactedMessageId : undefined,
        metadata: structuredClone(current.metadata),
        pinnedTarget: current.pinnedTarget ? structuredClone(current.pinnedTarget) : undefined,
        memoryConfig: current.memoryConfig ? structuredClone(current.memoryConfig) : undefined,
        version: this.optimisticLocking ? 1 : undefined,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      return { data: current, targetSessionId: targetId, forkedData: forked };
    });

    await acquireSessionLock(this.storage, this.userId, targetSessionId, async () => {
      await this.storage.saveSession(forkedData);
      if (typeof forkedData.version === "number") {
        setCommittedSessionVersion(this.storage, this.userId, targetSessionId, forkedData.version);
      } else {
        clearCommittedSessionVersion(this.storage, this.userId, targetSessionId);
      }
    });

    return new Session({
      userId: this.userId, sessionId: targetSessionId, system: data.systemContext,
      knowledge: this.sessionKnowledgeOptions, knowledgeService: this.knowledgeService,
      metadata: forkedData.metadata, pinnedTarget: this.explicitPinnedTarget,
      pinSession: this.pinSessionOption, reasoning: this.defaultReasoning,
      memory: this.sessionMemoryOptions, memoryManager: this.memoryManager,
      tools: this.defaultTools, maxToolRounds: this.defaultMaxToolRounds,
      optimisticLocking: this.optimisticLocking,
      persistToolsOnError: this.defaultPersistToolsOnError,
      hooks: this.hooks, logger: this.logger, storage: this.storage,
      provider: this.provider, contextBuilder: this.contextBuilder, initialData: forkedData,
    });
  }

  /** Export the complete conversation as formatted Markdown or JSON string. */
  async export(format: "markdown" | "json" = "markdown"): Promise<string> {
    return exportSessionData(await this.ensureLoaded(), format);
  }

  /**
   * Release resources, close active watchers, and unpin targets.
   * For guaranteed drain of pending async memory writes, await `flushMemory()` first.
   */
  close(): void {
    this.unpinTarget();
  }
}
