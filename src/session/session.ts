import type { IStorage } from "../storage/storage.js";
import type { IProvider } from "../provider/provider.js";
import {
  type Message,
  type MessageInput,
  toChatMessage,
} from "../types/message.js";
import {
  executeToolCall,
  formatSessionAsMarkdown,
  prepareTools,
  rollbackLastTurn,
} from "./session-helpers.js";
import type {
  SessionData,
  SessionChatOptions,
  SessionChatResult,
  SessionJsonOptions,
  SessionJsonResult,
  PinnedTargetInfo,
  ToolSpec,
} from "../types/session.js";
import type {
  ProviderChunkResponse,
  ChatMessage,
  EndpointTarget,
  ReasoningSetting,
  TargetInfo,
} from "../types/provider.js";
import type { AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { LoadBalancedProvider } from "../provider/load-balanced-provider.js";
import { ConflictError, InvalidRequestError } from "../types/errors.js";
import { parseTolerantMemoryJson } from "../memory/memory-extractor.js";
import { SessionStream } from "./session-stream.js";
import type {
  KnowledgeConfig,
  KnowledgeManager,
  SyncResult,
} from "../knowledge/knowledge-manager.js";
import type { ToolCall } from "../types/message.js";

export type KnowledgeFactory = (config: KnowledgeConfig, storage: IStorage) => KnowledgeManager;
import {
  DEFAULT_MEMORY_DEFAULTS,
  type MemoryKind,
  type MemoryRecord,
  type MemoryRetrievalOptions,
  type ResolvedSessionTags,
  type ScoredMemory,
  type SessionMemoryOptions,
} from "../types/memory.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import { MemoryStreamFilter, stripMemoryBlock } from "../memory/memory-stream-filter.js";
import { resolveSessionTags } from "../memory/tag-utils.js";
import {
  acquireSessionLock,
  clearCommittedSessionVersion,
  getCommittedSessionVersion,
  setCommittedSessionVersion,
} from "./session-locks.js";
import {
  buildMemorySnapshot,
  getEffectiveBoundaryTags,
  getEffectiveExtractMode,
  getEffectiveMemoryHooks,
  runPostTurnMemoryExtraction,
} from "./session-memory.js";
import { buildTurnRequest, normalizeMessageInput } from "./session-turn.js";

export interface SessionContextBuilder {
  buildContext(
    session: SessionData,
    provider: IProvider
  ): Promise<{
    system?: string;
    messages: ChatMessage[];
    compacted: boolean;
  }>;
}

/**
 * Session manages conversational state, persistence, and interactions for a single user/session.
 */
export class Session {
  private static defaultKnowledgeFactory?: KnowledgeFactory;

  /**
   * Registers the default `KnowledgeManager` factory used when `system` is a `KnowledgeConfig`.
   * Automatically called by the main `ai-session` entrypoint so `ai-session/core` stays free of `node:fs`.
   */
  static registerKnowledgeFactory(factory: KnowledgeFactory): void {
    Session.defaultKnowledgeFactory = factory;
  }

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
  private defaultTools?: ToolSpec[];
  private defaultMaxToolRounds: number;
  private optimisticLocking: boolean;
  private defaultPersistToolsOnError: boolean;
  private loadedVersion?: number;
  private hooks?: AIClientHooks;
  private logger?: Logger;
  private data?: SessionData;
  private knowledgeManager?: KnowledgeManager;
  private initialKnowledgeConfig?: KnowledgeConfig;
  private knowledgeFactory?: KnowledgeFactory;
  private memoryManager?: MemoryManager;
  private sessionMemoryOptions?: SessionMemoryOptions;
  private resolvedMemoryTags?: ResolvedSessionTags;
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
            setCommittedSessionVersion(
              this.storage,
              this.userId,
              this.sessionId,
              err.actualVersion
            );
          }
        }
        throw err;
      }
      return;
    }

    await this.storage.saveSession(data);
    if (typeof data.version === "number") {
      this.loadedVersion = data.version;
      setCommittedSessionVersion(this.storage, this.userId, this.sessionId, data.version);
    }
  }

  constructor(options: {
    userId: string;
    sessionId: string;
    system?: string | KnowledgeConfig;
    metadata?: Record<string, unknown>;
    pinnedTarget?: number | string | EndpointTarget;
    pinSession?: boolean;
    reasoning?: ReasoningSetting;
    memory?: boolean | string[] | SessionMemoryOptions;
    memoryManager?: MemoryManager;
    tools?: ToolSpec[];
    maxToolRounds?: number;
    optimisticLocking?: boolean;
    persistToolsOnError?: boolean;
    hooks?: AIClientHooks;
    logger?: Logger;
    storage: IStorage;
    provider: IProvider;
    contextBuilder?: SessionContextBuilder;
    knowledgeFactory?: KnowledgeFactory;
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
    this.defaultTools = options.tools;
    this.defaultMaxToolRounds = options.maxToolRounds ?? 5;
    this.optimisticLocking = options.optimisticLocking ?? true;
    this.defaultPersistToolsOnError = options.persistToolsOnError ?? true;
    this.hooks = options.hooks;
    this.logger = options.logger;
    this.storage = options.storage;
    this.provider = options.provider;
    this.contextBuilder = options.contextBuilder;

    // Configure persistent memory if enabled on this session
    if (options.memory && options.memoryManager) {
      let memOpts: SessionMemoryOptions;
      if (options.memory === true) {
        memOpts = { enabled: true };
      } else if (Array.isArray(options.memory)) {
        memOpts = { enabled: true, tags: options.memory };
      } else {
        memOpts = { enabled: options.memory.enabled !== false, ...options.memory };
      }

      if (memOpts.enabled !== false) {
        this.memoryManager = options.memoryManager;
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
          lb.pinSession(this.sessionId, this.explicitPinnedTarget);
        } catch {
          // Gracefully ignore if target not found yet
        }
      }
    }

    this.knowledgeFactory = options.knowledgeFactory;
    const rawSystem = options.system;
    if (
      rawSystem &&
      typeof rawSystem === "object" &&
      ("path" in rawSystem || "files" in rawSystem || "content" in rawSystem)
    ) {
      const factory = this.knowledgeFactory ?? Session.defaultKnowledgeFactory;
      if (!factory) {
        throw new InvalidRequestError(
          "KnowledgeConfig requires a registered KnowledgeManager factory; import from 'ai-session' or pass options.knowledgeFactory"
        );
      }
      this.initialKnowledgeConfig = rawSystem;
      this.knowledgeManager = factory(rawSystem, this.storage);
    } else if (typeof rawSystem === "string") {
      this.initialSystem = rawSystem;
    }
  }

  /**
   * Helper to unwrap underlying LoadBalancedProvider across proxy wrappers (like CachedProvider).
   */
  private getUnderlyingLoadBalancedProvider(): LoadBalancedProvider | undefined {
    let cur: any = this.provider;
    while (cur) {
      if (cur instanceof LoadBalancedProvider) {
        return cur;
      }
      if (typeof cur.getUnderlyingProvider === "function") {
        cur = cur.getUnderlyingProvider();
      } else {
        break;
      }
    }
    return undefined;
  }

  private generateId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  /**
   * Ensures the session data is loaded from storage or initialized.
   */
  private async ensureLoaded(): Promise<SessionData> {
    const committedVersion = getCommittedSessionVersion(
      this.storage,
      this.userId,
      this.sessionId
    );
    if (
      this.data &&
      (committedVersion === undefined || (this.loadedVersion ?? 0) === committedVersion)
    ) {
      return this.data;
    }

    const existing = await this.storage.loadSession(this.userId, this.sessionId);
    if (existing) {
      this.data = existing;
      this.loadedVersion = existing.version ?? 0;
      if (committedVersion === undefined || this.loadedVersion > committedVersion) {
        setCommittedSessionVersion(
          this.storage,
          this.userId,
          this.sessionId,
          this.loadedVersion
        );
      }

      if (this.initialSystem && !this.data.systemContext) {
        this.data.systemContext = this.initialSystem;
        await this.persistSession(this.data);
      }

      const memSnapshot = buildMemorySnapshot(this.sessionMemoryOptions);
      if (memSnapshot && !this.data.memoryConfig) {
        this.data.memoryConfig = memSnapshot;
        await this.persistSession(this.data);
      }

      // Re-activate previously pinned target from persistent session data if not explicitly set
      if (this.data.pinnedTarget && this.explicitPinnedTarget === undefined) {
        const lb = this.getUnderlyingLoadBalancedProvider();
        if (lb) {
          const matcher =
            this.data.pinnedTarget.index !== undefined
              ? this.data.pinnedTarget.index
              : this.data.pinnedTarget.baseUrl;
          if (matcher !== undefined) {
            try {
              lb.pinSession(this.sessionId, matcher);
            } catch {
              // Ignore if previously pinned target is no longer configured
            }
          }
        }
      }

      return this.data;
    }

    const now = Date.now();
    this.loadedVersion = 0;
    const newData: SessionData = {
      userId: this.userId,
      sessionId: this.sessionId,
      systemContext: this.initialSystem,
      messages: [],
      summary: undefined,
      metadata: this.initialMetadata ? { ...this.initialMetadata } : {},
      memoryConfig: buildMemorySnapshot(this.sessionMemoryOptions),
      createdAt: now,
      updatedAt: now,
    };

    await this.persistSession(newData);
    this.data = newData;
    return this.data;
  }

  private normalizeMessageInput(input: MessageInput): Message {
    return normalizeMessageInput(input, this.generateId());
  }

  private getEffectiveMemoryHooks() {
    return getEffectiveMemoryHooks(this.memoryManager, this.sessionMemoryOptions);
  }

  private getEffectiveBoundaryTags() {
    return getEffectiveBoundaryTags(this.memoryManager, this.sessionMemoryOptions);
  }

  private getEffectiveExtractMode() {
    return getEffectiveExtractMode(this.memoryManager, this.sessionMemoryOptions);
  }

  private runPostTurnMemoryExtraction(params: {
    userMessage: Message;
    assistantRawText?: string;
    extractedJsonText?: string | null;
    truncated?: boolean;
  }): Promise<void> {
    return runPostTurnMemoryExtraction({
      userId: this.userId,
      sessionId: this.sessionId,
      memoryManager: this.memoryManager,
      sessionMemoryOptions: this.sessionMemoryOptions,
      resolvedMemoryTags: this.resolvedMemoryTags,
      pendingMemoryOps: this.pendingMemoryOps,
      ...params,
    });
  }

  /**
   * Builds the provider request messages and system prompt for a single turn.
   * Shared by both `chat()` and `chatStream()` to avoid drift.
   */
  private buildTurnRequest(
    sessionData: SessionData,
    userMessage: Message,
    options?: SessionChatOptions
  ) {
    return buildTurnRequest({
      userId: this.userId,
      sessionId: this.sessionId,
      sessionData,
      userMessage,
      provider: this.provider,
      knowledgeManager: this.knowledgeManager,
      contextBuilder: this.contextBuilder,
      memoryManager: this.memoryManager,
      sessionMemoryOptions: this.sessionMemoryOptions,
      resolvedMemoryTags: this.resolvedMemoryTags,
      hooks: this.hooks,
      options,
    });
  }

  /**
   * Send a chat message, invoke the provider, automatically execute tool calls (when handlers are provided),
   * persist the conversation, and return the result.
   */
  async chat(input: MessageInput, options?: SessionChatOptions): Promise<SessionChatResult> {
    return this.acquireLock(async () => {
      const startedAt = Date.now();
      const sessionData = await this.ensureLoaded();
      const initialMessageCount = sessionData.messages.length;
      const userMessage = this.normalizeMessageInput(input);

      // Append user message to full history
      sessionData.messages.push(userMessage);
      sessionData.updatedAt = Date.now();

      const effectiveTools = options?.tools ?? this.defaultTools;
      const { toolDefs, toolMap } = prepareTools(effectiveTools);
      const maxToolRounds = Math.max(0, options?.maxToolRounds ?? this.defaultMaxToolRounds);

      const { requestMessages, systemPrompt, compacted, customOptions } = await this.buildTurnRequest(
        sessionData,
        userMessage,
        options
      );

      safeInvokeHook(this.hooks?.onRequestStart, {
        userId: this.userId,
        sessionId: this.sessionId,
        protocol: this.provider.protocol,
        streaming: false,
        messageCount: requestMessages.length,
      });

      const effectiveReasoning = options?.reasoning ?? this.defaultReasoning;
      const loopMessages: ChatMessage[] = [...requestMessages];
      let toolRounds = 0;
      let totalToolCalls = 0;
      let response;

      try {
        while (true) {
          response = await this.provider.chat({
            messages: loopMessages,
            system: systemPrompt,
            temperature: options?.temperature,
            maxTokens: options?.maxTokens,
            signal: options?.signal,
            tools: toolDefs,
            toolChoice: options?.toolChoice,
            customOptions,
            sessionId: this.sessionId,
            userId: this.userId,
            pinnedTarget: this.explicitPinnedTarget,
            pinSession: this.pinSessionOption,
            reasoning: effectiveReasoning,
          });

          const requestedCalls = response.toolCalls;
          const canExecute =
            requestedCalls &&
            requestedCalls.length > 0 &&
            toolRounds < maxToolRounds &&
            requestedCalls.some((tc) => typeof toolMap.get(tc.name)?.execute === "function");

          if (!canExecute || !requestedCalls) {
            break;
          }

          toolRounds++;
          totalToolCalls += requestedCalls.length;

          // Record assistant tool-call message in both loop context and persisted session history
          const assistantCallMsg: Message = {
            id: this.generateId(),
            role: "assistant",
            content: response.content,
            toolCalls: requestedCalls,
            createdAt: Date.now(),
          };
          sessionData.messages.push(assistantCallMsg);
          loopMessages.push({
            role: "assistant",
            content: response.content,
            toolCalls: requestedCalls,
          });

          for (const call of requestedCalls) {
            const serializedResult = await executeToolCall({
              call,
              toolMap,
              round: toolRounds,
              userId: this.userId,
              sessionId: this.sessionId,
              signal: options?.signal,
              hooks: this.hooks,
              logger: this.logger,
            });

            const toolMsg: Message = {
              id: this.generateId(),
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: serializedResult,
              createdAt: Date.now(),
            };
            sessionData.messages.push(toolMsg);
            loopMessages.push({
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: serializedResult,
            });
          }
        }
      } catch (err) {
        const shouldPersistTools =
          toolRounds > 0 && (options?.persistToolsOnError ?? this.defaultPersistToolsOnError);
        if (shouldPersistTools) {
          sessionData.updatedAt = Date.now();
          await this.persistSession(sessionData).catch((persistErr) => {
            this.logger?.warn?.("Failed to persist partial tool-calling turn after error", {
              sessionId: this.sessionId,
              error: persistErr instanceof Error ? persistErr.message : String(persistErr),
            });
          });
        } else {
          // Rollback uncommitted messages from this turn if provider call fails before any tool ran
          sessionData.messages.length = initialMessageCount;
        }
        safeInvokeHook(this.hooks?.onRequestError, {
          userId: this.userId,
          sessionId: this.sessionId,
          protocol: this.provider.protocol,
          streaming: false,
          durationMs: Date.now() - startedAt,
          error: err,
        });
        throw err;
      }

      let cleanContent = response.content;
      let extractedJson: string | null = null;
      let truncated = false;

      if (this.memoryManager && this.resolvedMemoryTags && this.getEffectiveExtractMode() === "inline") {
        const stripped = stripMemoryBlock(response.content, this.getEffectiveBoundaryTags());
        cleanContent = stripped.cleanText;
        extractedJson = stripped.capturedJson;
        truncated = stripped.truncated;
      }

      const assistantMessage: Message = {
        id: this.generateId(),
        role: "assistant",
        content: cleanContent,
        toolCalls: response.toolCalls,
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

      await this.persistSession(sessionData);

      if (this.memoryManager && this.resolvedMemoryTags) {
        await this.runPostTurnMemoryExtraction({
          userMessage,
          assistantRawText: cleanContent,
          extractedJsonText: extractedJson,
          truncated,
        });
      }

      const cached = Boolean(
        response.cached ?? (response.raw as Record<string, unknown> | undefined)?.cached
      );
      safeInvokeHook(this.hooks?.onRequestEnd, {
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
        usage: response.usage,
        compacted,
        cached,
        target: response.target,
        raw: response.raw,
      };
    });
  }

  /**
   * Send a chat message expecting a structured JSON object response.
   * Performs tolerant JSON extraction (markdown fence stripping / outer brace recovery),
   * optional runtime validation (e.g. Zod `schema.parse`), and bounded corrective retries.
   *
   * JSON schema instructions and failed retry turns are kept ephemeral so persisted session
   * history stays clean (and rolled back completely if all attempts fail).
   */
  async chatJson<T = Record<string, unknown>>(
    input: MessageInput,
    options?: SessionJsonOptions<T>
  ): Promise<SessionJsonResult<T>> {
    return this.acquireLock(async () => {
      const startedAt = Date.now();
      const maxParseRetries = Math.max(0, options?.maxParseRetries ?? 1);
      const schemaBlock = options?.schema
        ? `\nMatch this JSON Schema strictly:\n${JSON.stringify(options.schema)}`
        : "";
      const jsonInstruction =
        `Respond ONLY with a valid JSON value (no prose or explanation outside JSON).${schemaBlock}`;

      const sessionData = await this.ensureLoaded();
      const initialMessageCount = sessionData.messages.length;
      const userMessage = this.normalizeMessageInput(input);

      // Persist ONLY the clean user prompt without verbose JSON schema instructions
      sessionData.messages.push(userMessage);
      sessionData.updatedAt = Date.now();

      const customOptions =
        this.provider.protocol === "openai" && options?.customOptions?.response_format === undefined
          ? { ...options?.customOptions, response_format: { type: "json_object" } }
          : options?.customOptions;

      const { requestMessages, systemPrompt, compacted } = await this.buildTurnRequest(
        sessionData,
        userMessage,
        { ...options, customOptions }
      );

      // Attach JSON instruction ephemerally to the last user message in the outbound request only
      const loopMessages: ChatMessage[] = requestMessages.map((m) =>
        toChatMessage(m, { cloneContent: true })
      );
      let lastUserIdx = -1;
      for (let i = loopMessages.length - 1; i >= 0; i--) {
        if (loopMessages[i].role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx !== -1) {
        const target = loopMessages[lastUserIdx];
        if (typeof target.content === "string") {
          target.content = `${target.content}\n\n${jsonInstruction}`;
        } else if (Array.isArray(target.content)) {
          target.content = [...target.content, { type: "text", text: `\n\n${jsonInstruction}` }];
        }
      } else {
        loopMessages.push({ role: "user", content: jsonInstruction });
      }

      const effectiveTools = options?.tools ?? this.defaultTools;
      const { toolDefs } = prepareTools(effectiveTools);
      const effectiveReasoning = options?.reasoning ?? this.defaultReasoning;

      safeInvokeHook(this.hooks?.onRequestStart, {
        userId: this.userId,
        sessionId: this.sessionId,
        protocol: this.provider.protocol,
        streaming: false,
        messageCount: loopMessages.length,
      });

      let lastError: string | undefined;
      try {
        for (let attempt = 0; attempt <= maxParseRetries; attempt++) {
          const response = await this.provider.chat({
            messages: loopMessages,
            system: systemPrompt,
            temperature: options?.temperature,
            maxTokens: options?.maxTokens,
            signal: options?.signal,
            tools: toolDefs,
            toolChoice: options?.toolChoice,
            customOptions,
            sessionId: this.sessionId,
            userId: this.userId,
            pinnedTarget: this.explicitPinnedTarget,
            pinSession: this.pinSessionOption,
            reasoning: effectiveReasoning,
          });

          let cleanContent = response.content;
          if (
            this.memoryManager &&
            this.resolvedMemoryTags &&
            this.getEffectiveExtractMode() === "inline"
          ) {
            cleanContent = stripMemoryBlock(response.content, this.getEffectiveBoundaryTags()).cleanText;
          }

          const parsed = parseTolerantMemoryJson(cleanContent);
          if (parsed.ok) {
            try {
              const validated = options?.validate
                ? options.validate(parsed.data)
                : (parsed.data as T);

              const assistantMessage: Message = {
                id: this.generateId(),
                role: "assistant",
                content: cleanContent,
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

              await this.persistSession(sessionData);

              const cached = Boolean(
                response.cached ?? (response.raw as Record<string, unknown> | undefined)?.cached
              );
              safeInvokeHook(this.hooks?.onRequestEnd, {
                userId: this.userId,
                sessionId: this.sessionId,
                protocol: this.provider.protocol,
                streaming: false,
                durationMs: Date.now() - startedAt,
                usage: response.usage,
                cached,
                compacted,
                target: response.target,
              });

              return {
                message: assistantMessage,
                content: cleanContent,
                reasoning: response.reasoning,
                toolCalls: response.toolCalls,
                stopReason: response.stopReason,
                usage: response.usage,
                compacted,
                cached,
                target: response.target,
                raw: response.raw,
                data: validated,
              };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
            }
          } else {
            lastError = parsed.reason;
          }

          if (attempt < maxParseRetries) {
            loopMessages.push({ role: "assistant", content: cleanContent });
            loopMessages.push({
              role: "user",
              content:
                `Your previous response was invalid JSON (${lastError}). ` +
                `Please reply again with ONLY the corrected valid JSON.${schemaBlock}`,
            });
          }
        }

        throw new InvalidRequestError(
          `Failed to parse structured JSON response after ${maxParseRetries + 1} attempt(s): ${lastError}`
        );
      } catch (err) {
        sessionData.messages.length = initialMessageCount;
        safeInvokeHook(this.hooks?.onRequestError, {
          userId: this.userId,
          sessionId: this.sessionId,
          protocol: this.provider.protocol,
          streaming: false,
          durationMs: Date.now() - startedAt,
          error: err,
        });
        throw err;
      }
    });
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
    return this.acquireLock(async () => {
      const sessionData = await this.ensureLoaded();
      const userMessage = this.normalizeMessageInput(input);

      sessionData.messages.push(userMessage);
      sessionData.updatedAt = Date.now();

      const startedAt = Date.now();
      const { requestMessages, systemPrompt, compacted, customOptions } = await this.buildTurnRequest(
        sessionData,
        userMessage,
        options
      );

      safeInvokeHook(this.hooks?.onRequestStart, {
        userId: this.userId,
        sessionId: this.sessionId,
        protocol: this.provider.protocol,
        streaming: true,
        messageCount: requestMessages.length,
      });

      const effectiveTools = options?.tools ?? this.defaultTools;
      const { toolDefs } = prepareTools(effectiveTools);
      const effectiveReasoning = options?.reasoning ?? this.defaultReasoning;
      let stream: AsyncIterable<ProviderChunkResponse>;
      try {
        stream = await this.provider.chatStream({
          messages: requestMessages,
          system: systemPrompt,
          temperature: options?.temperature,
          maxTokens: options?.maxTokens,
          signal: options?.signal,
          tools: toolDefs,
          toolChoice: options?.toolChoice,
          customOptions,
          sessionId: this.sessionId,
          userId: this.userId,
          pinnedTarget: this.explicitPinnedTarget,
          pinSession: this.pinSessionOption,
          reasoning: effectiveReasoning,
        });
      } catch (err) {
        sessionData.messages.pop();
        safeInvokeHook(this.hooks?.onRequestError, {
          userId: this.userId,
          sessionId: this.sessionId,
          protocol: this.provider.protocol,
          streaming: true,
          durationMs: Date.now() - startedAt,
          error: err,
        });
        throw err;
      }

      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const self = this;
      const useInlineFilter =
        Boolean(this.memoryManager && this.resolvedMemoryTags) &&
        this.getEffectiveExtractMode() === "inline";
      const memoryFilter = useInlineFilter
        ? new MemoryStreamFilter(this.getEffectiveBoundaryTags())
        : null;

      return (async function* () {
        let fullContent = "";
        let finalUsage;
        let finalToolCalls: ToolCall[] | undefined;
        let finalTarget: TargetInfo | undefined;
        let lastRaw: unknown;
        let wasCached = false;
        let completed = false;
        let failed = false;

        try {
          for await (const chunk of stream) {
            if (chunk.usage) {
              finalUsage = chunk.usage;
            }
            if (chunk.toolCalls && chunk.toolCalls.length > 0) {
              finalToolCalls = chunk.toolCalls;
            }
            if (chunk.target) {
              finalTarget = chunk.target;
            }
            if (chunk.raw !== undefined) {
              lastRaw = chunk.raw;
            }
            if (chunk.cached) {
              wasCached = true;
            }

            if (memoryFilter) {
              const safeDelta = chunk.delta ? memoryFilter.push(chunk.delta) : "";
              if (safeDelta) {
                fullContent += safeDelta;
              }
              if (safeDelta || chunk.reasoning || chunk.done || chunk.usage || chunk.toolCalls?.length) {
                yield {
                  ...chunk,
                  delta: safeDelta,
                };
              }
            } else {
              if (chunk.delta) {
                fullContent += chunk.delta;
              }
              yield chunk;
            }
          }

          let capturedJson: string | null = null;
          let truncated = false;

          if (memoryFilter) {
            const { flushed, result } = memoryFilter.finish();
            if (flushed) {
              fullContent += flushed;
              yield {
                delta: flushed,
                role: "assistant" as const,
                done: false,
                target: finalTarget,
                raw: lastRaw,
              };
            }
            fullContent = result.cleanText;
            capturedJson = result.capturedJson;
            truncated = result.truncated;
          }

          await self.acquireLock(async () => {
            const assistantMessage: Message = {
              id: self.generateId(),
              role: "assistant",
              content: fullContent,
              toolCalls: finalToolCalls,
              createdAt: Date.now(),
            };

            sessionData.messages.push(assistantMessage);
            sessionData.updatedAt = Date.now();

            if (finalTarget) {
              sessionData.pinnedTarget = {
                index: finalTarget.index,
                baseUrl: finalTarget.baseUrl,
                protocol: finalTarget.protocol,
                model: finalTarget.model,
              };
            }

            await self.persistSession(sessionData);
          });

          completed = true;

          safeInvokeHook(self.hooks?.onRequestEnd, {
            userId: self.userId,
            sessionId: self.sessionId,
            protocol: self.provider.protocol,
            streaming: true,
            durationMs: Date.now() - startedAt,
            usage: finalUsage,
            cached: wasCached || Boolean((lastRaw as Record<string, unknown> | undefined)?.cached),
            compacted,
            target: finalTarget,
          });

          if (self.memoryManager && self.resolvedMemoryTags && !truncated) {
            await self.runPostTurnMemoryExtraction({
              userMessage,
              assistantRawText: fullContent,
              extractedJsonText: capturedJson,
              truncated: false,
            });
          } else if (self.memoryManager && self.resolvedMemoryTags && truncated) {
            await self.runPostTurnMemoryExtraction({
              userMessage,
              assistantRawText: fullContent,
              extractedJsonText: null,
              truncated: true,
            });
          }
        } catch (err) {
          failed = true;
          if (memoryFilter) {
            // Swallow any unclosed memory JSON on abort/error
            const { result } = memoryFilter.finish();
            fullContent = result.cleanText;
          }
          const isAbort =
            (err instanceof Error && err.name === "AbortError") || options?.signal?.aborted;
          await self.acquireLock(async () => {
            if (fullContent.length === 0 && !isAbort) {
              const idx = sessionData.messages.findIndex((m) => m.id === userMessage.id);
              if (idx !== -1) {
                sessionData.messages.splice(idx, 1);
              }
            } else {
              // Keep user message and record partial assistant turn
              const partialAssistant: Message = {
                id: self.generateId(),
                role: "assistant",
                content: fullContent,
                createdAt: Date.now(),
                metadata: { interrupted: true, aborted: Boolean(isAbort) },
              };
              sessionData.messages.push(partialAssistant);
              sessionData.updatedAt = Date.now();
              await self.persistSession(sessionData).catch(() => {});
            }
          });
          safeInvokeHook(self.hooks?.onRequestError, {
            userId: self.userId,
            sessionId: self.sessionId,
            protocol: self.provider.protocol,
            streaming: true,
            durationMs: Date.now() - startedAt,
            error: err,
          });
          throw err;
        } finally {
          // Handle early consumer cancellation (`break` / `return` out of `for await`)
          if (!completed && !failed) {
            if (memoryFilter) {
              const { result } = memoryFilter.finish();
              fullContent = result.cleanText;
            }
            const isAbort = Boolean(options?.signal?.aborted);
            await self.acquireLock(async () => {
              const userIdx = sessionData.messages.findIndex((m) => m.id === userMessage.id);
              if (userIdx === -1) {
                return;
              }
              if (fullContent.length === 0 && !isAbort) {
                sessionData.messages.splice(userIdx, 1);
              } else {
                const partialAssistant: Message = {
                  id: self.generateId(),
                  role: "assistant",
                  content: fullContent,
                  createdAt: Date.now(),
                  metadata: { interrupted: true, cancelled: true, aborted: isAbort },
                };
                sessionData.messages.push(partialAssistant);
                sessionData.updatedAt = Date.now();
                await self.persistSession(sessionData).catch(() => {});
              }
            });
          }
        }
      })();
    });
  }

  /**
   * Stream a chat response returning an ergonomic SessionStream wrapper.
   * SessionStream provides .text(), .reasoning(), .onText(), .onReasoning(), .toReadableStream(), and .pipeToResponse().
   */
  async stream(
    input: MessageInput,
    options?: SessionChatOptions
  ): Promise<SessionStream> {
    const rawStream = await this.chatStream(input, options);
    return new SessionStream(rawStream);
  }

  /**
   * Access attached KnowledgeManager instance, if configured.
   */
  getKnowledgeManager(): KnowledgeManager | undefined {
    return this.knowledgeManager;
  }

  /**
   * Access attached MemoryManager instance, if memory is enabled for this session.
   */
  getMemoryManager(): MemoryManager | undefined {
    return this.memoryManager;
  }

  /**
   * Manually persist a memory into this session's configured write tags (or explicit tags).
   */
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

  /**
   * Manually retrieve memories relevant to `query` from this session's configured read tags.
   */
  async recall(
    query: string,
    options?: MemoryRetrievalOptions
  ): Promise<ScoredMemory[]> {
    if (!this.memoryManager || !this.resolvedMemoryTags) {
      return [];
    }
    const res = await this.memoryManager.retriever.retrieve({
      query,
      readTags: this.resolvedMemoryTags.readTags,
      userId: this.userId,
      sessionId: this.sessionId,
      options: {
        ...this.sessionMemoryOptions?.retrieval,
        ...options,
      },
      hooks: this.getEffectiveMemoryHooks(),
      recordHits: false,
    });
    return res.memories;
  }

  /**
   * Waits for any in-flight memory extraction and persistence operations for this session.
   */
  async flushMemory(): Promise<void> {
    if (this.pendingMemoryOps.size > 0) {
      await Promise.allSettled(Array.from(this.pendingMemoryOps));
    }
    if (this.memoryManager) {
      await this.memoryManager.flush();
    }
  }

  /**
   * Explicitly trigger knowledge synchronization for this session's knowledge base.
   */
  async syncKnowledge(): Promise<SyncResult | undefined> {
    if (this.knowledgeManager) {
      return this.knowledgeManager.sync();
    }
    return undefined;
  }

  /**
   * Get the complete message history for this session.
   */
  async getHistory(): Promise<Message[]> {
    const data = await this.ensureLoaded();
    return structuredClone(data.messages);
  }

  /**
   * Get the current compact summary, if any exists.
   */
  async getSummary(): Promise<string | undefined> {
    const data = await this.ensureLoaded();
    return data.summary;
  }

  /**
   * Get metadata associated with this session.
   */
  async getMetadata(): Promise<Record<string, unknown>> {
    const data = await this.ensureLoaded();
    return structuredClone(data.metadata ?? {});
  }

  /**
   * Update metadata for this session.
   */
  async updateMetadata(metadata: Record<string, unknown>): Promise<void> {
    return this.acquireLock(async () => {
      const data = await this.ensureLoaded();
      data.metadata = { ...data.metadata, ...metadata };
      data.updatedAt = Date.now();
      await this.persistSession(data);
    });
  }

  /**
   * Clear conversation history while retaining session identity and systemContext.
   */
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

  /**
   * Delete this session from storage.
   */
  async delete(): Promise<boolean> {
    const deleted = await this.storage.deleteSession(this.userId, this.sessionId);
    this.unpinTarget();
    this.data = undefined;
    this.loadedVersion = undefined;
    clearCommittedSessionVersion(this.storage, this.userId, this.sessionId);
    return deleted;
  }

  /**
   * Return complete raw SessionData snapshot.
   */
  async getData(): Promise<SessionData> {
    const data = await this.ensureLoaded();
    return structuredClone(data);
  }

  /**
   * Force reload session data from storage, discarding in-memory cache.
   */
  async reload(): Promise<SessionData> {
    this.data = undefined;
    this.loadedVersion = undefined;
    return this.ensureLoaded();
  }

  /**
   * Get pinned EndpointTarget object for this session, if currently bound to a LoadBalancedProvider.
   */
  getPinnedTarget(): EndpointTarget | undefined {
    const lb = this.getUnderlyingLoadBalancedProvider();
    if (lb) {
      return lb.getPinnedTarget(this.sessionId);
    }
    return undefined;
  }

  /**
   * Get pinned target info (index, baseUrl, protocol, model) for this session.
   */
  getPinnedTargetInfo(): PinnedTargetInfo | undefined {
    const lb = this.getUnderlyingLoadBalancedProvider();
    if (lb) {
      const idx = lb.getPinnedTargetIndex(this.sessionId);
      const target = lb.getPinnedTarget(this.sessionId);
      if (target) {
        return {
          index: idx,
          baseUrl: target.baseUrl,
          protocol: target.protocol,
          model: target.model,
        };
      }
    }
    return this.data?.pinnedTarget;
  }

  /**
   * Explicitly pin this session to a specific API target index, URL, or EndpointTarget.
   */
  pinTarget(target: number | string | EndpointTarget): void {
    this.explicitPinnedTarget = target;
    const lb = this.getUnderlyingLoadBalancedProvider();
    if (lb) {
      lb.pinSession(this.sessionId, target);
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
  }

  /**
   * Unpin this session, allowing dynamic load balancing to distribute subsequent requests.
   */
  unpinTarget(): void {
    this.explicitPinnedTarget = undefined;
    const lb = this.getUnderlyingLoadBalancedProvider();
    if (lb) {
      lb.unpinSession(this.sessionId);
    }
    if (this.data) {
      this.data.pinnedTarget = undefined;
    }
  }

  /**
   * Return total count of messages currently in history.
   */
  async getMessageCount(): Promise<number> {
    const data = await this.ensureLoaded();
    return data.messages.length;
  }

  /**
   * Rollback the most recent conversation turn (undoes the last user message and assistant message).
   * Returns the popped messages, or null if no turns exist to rollback.
   */
  async rollback(): Promise<{ userMessage?: Message; assistantMessage?: Message } | null> {
    return this.acquireLock(async () => {
      const data = await this.ensureLoaded();
      const rolled = rollbackLastTurn(data.messages);
      if (!rolled) {
        return null;
      }

      if (
        typeof data.compactedMessageCount === "number" &&
        data.compactedMessageCount > data.messages.length
      ) {
        data.compactedMessageCount = data.messages.length;
        data.lastCompactedMessageId =
          data.messages.length > 0 ? data.messages[data.messages.length - 1].id : undefined;
      }

      data.updatedAt = Date.now();
      await this.persistSession(data);

      return {
        userMessage: rolled.userMessage,
        assistantMessage: rolled.assistantMessage,
      };
    });
  }

  /**
   * Fork this session into a new independent session.
   * Optionally copies messages only up to `upToMessageIndex` (exclusive), enabling "retry from message #N".
   */
  async fork(newSessionId?: string, upToMessageIndex?: number): Promise<Session> {
    const data = await this.ensureLoaded();
    const targetSessionId = newSessionId || `${this.sessionId}_fork_${Date.now()}`;

    const sliceMessages =
      upToMessageIndex !== undefined
        ? data.messages.slice(0, upToMessageIndex)
        : data.messages;

    const forkedData: SessionData = {
      userId: this.userId,
      sessionId: targetSessionId,
      messages: structuredClone(sliceMessages),
      systemContext: data.systemContext,
      summary: upToMessageIndex === undefined ? data.summary : undefined,
      compactedMessageCount:
        upToMessageIndex === undefined ? data.compactedMessageCount : undefined,
      lastCompactedMessageId:
        upToMessageIndex === undefined ? data.lastCompactedMessageId : undefined,
      metadata: structuredClone(data.metadata),
      pinnedTarget: data.pinnedTarget ? structuredClone(data.pinnedTarget) : undefined,
      memoryConfig: data.memoryConfig ? structuredClone(data.memoryConfig) : undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await this.storage.saveSession(forkedData);

    return new Session({
      userId: this.userId,
      sessionId: targetSessionId,
      system: this.initialKnowledgeConfig ?? data.systemContext,
      metadata: forkedData.metadata,
      pinnedTarget: this.explicitPinnedTarget,
      pinSession: this.pinSessionOption,
      reasoning: this.defaultReasoning,
      memory: this.sessionMemoryOptions,
      memoryManager: this.memoryManager,
      tools: this.defaultTools,
      maxToolRounds: this.defaultMaxToolRounds,
      hooks: this.hooks,
      logger: this.logger,
      storage: this.storage,
      provider: this.provider,
      contextBuilder: this.contextBuilder,
      knowledgeFactory: this.knowledgeFactory,
    });
  }

  /**
   * Export the complete conversation as formatted Markdown or JSON string.
   */
  async export(format: "markdown" | "json" = "markdown"): Promise<string> {
    const data = await this.ensureLoaded();
    if (format === "json") {
      return JSON.stringify(data, null, 2);
    }
    return formatSessionAsMarkdown(data);
  }

  /**
   * Release resources, close active watchers, and unpin targets.
   * For guaranteed drain of pending async memory writes, await `flushMemory()` first.
   */
  close(): void {
    if (this.knowledgeManager) {
      this.knowledgeManager.close();
    }
    this.unpinTarget();
  }
}
