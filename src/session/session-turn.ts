import type { IProvider } from "../provider/provider.js";
import type { KnowledgeService } from "../knowledge/knowledge-service.js";
import type { ExternalCacheService } from "../knowledge/external-cache-service.js";
import { buildWebCacheExtractInstruction } from "../knowledge/external-cache-extractor.js";
import { routeKnowledgeBasesWithFallback } from "../knowledge/knowledge-router.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import type { SessionExternalCacheOptions } from "../types/external-cache.js";
import type { SessionKnowledgeOptions } from "../types/knowledge.js";
import {
  DEFAULT_MEMORY_DEFAULTS,
  type MemoryRetrievalOptions,
  type ResolvedSessionTags,
  type SessionMemoryOptions,
} from "../types/memory.js";
import {
  type Message,
  type MessageInput,
  extractTextFromContent,
  toChatMessage,
} from "../types/message.js";
import type { ChatMessage } from "../types/provider.js";
import type { SessionChatOptions, SessionData } from "../types/session.js";
import type { AIClientHooks } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { defaultTokenEstimator, type TokenEstimatorFn } from "../context/token-estimator.js";
import type { SessionContextBuilder } from "./session.js";
import {
  getEffectiveBoundaryTags,
  getEffectiveMemoryHooks,
  getPreviousUserText,
  injectEphemeralMemoryIntoMessages,
} from "./session-memory.js";

export function normalizeMessageInput(input: MessageInput, id: string): Message {
  const now = Date.now();

  if (typeof input === "string") {
    return {
      id,
      role: "user",
      content: input,
      createdAt: now,
    };
  }

  const msg: Message = {
    id,
    role: input.role || "user",
    content: input.content,
    createdAt: now,
    metadata: input.metadata,
  };
  if (input.toolCalls && input.toolCalls.length > 0) {
    msg.toolCalls = input.toolCalls;
  }
  if (input.toolCallId !== undefined) {
    msg.toolCallId = input.toolCallId;
  }
  if (input.name !== undefined) {
    msg.name = input.name;
  }
  return msg;
}

export interface BuildTurnRequestParams {
  userId: string;
  sessionId: string;
  sessionData: SessionData;
  userMessage: Message;
  provider: IProvider;
  knowledgeService?: KnowledgeService;
  sessionKnowledgeOptions?: SessionKnowledgeOptions;
  externalCache?: ExternalCacheService;
  sessionWebCacheOptions?: SessionExternalCacheOptions;
  contextBuilder?: SessionContextBuilder;
  memoryManager?: MemoryManager;
  sessionMemoryOptions?: SessionMemoryOptions;
  resolvedMemoryTags?: ResolvedSessionTags;
  hooks?: AIClientHooks;
  options?: SessionChatOptions;
  /** Skip injecting inline `<<<AI_MEMORY>>>` extraction instructions (e.g., for `chatJson()`). */
  skipInlineMemoryPrompt?: boolean;
}

export async function buildTurnRequest(params: BuildTurnRequestParams): Promise<{
  requestMessages: ChatMessage[];
  systemPrompt?: string;
  compacted: boolean;
  customOptions?: Record<string, unknown>;
}> {
  const {
    userId,
    sessionId,
    sessionData,
    userMessage,
    provider,
    knowledgeService,
    sessionKnowledgeOptions,
    externalCache,
    sessionWebCacheOptions,
    contextBuilder,
    memoryManager,
    sessionMemoryOptions,
    resolvedMemoryTags,
    hooks,
    options,
    skipInlineMemoryPrompt,
  } = params;

  let requestMessages: ChatMessage[];
  let systemPrompt = sessionData.systemContext;
  let compacted = false;
  let customOptions = options?.customOptions;
  const estimator: TokenEstimatorFn =
    (contextBuilder as { tokenEstimator?: TokenEstimatorFn } | undefined)?.tokenEstimator ??
    defaultTokenEstimator;
  let reservedSystemTokens = 0;

  const hasKnowledgeOpts =
    knowledgeService &&
    sessionKnowledgeOptions &&
    (Boolean(sessionKnowledgeOptions.autoRoute) ||
      (sessionKnowledgeOptions.kbs && sessionKnowledgeOptions.kbs.length > 0) ||
      (sessionKnowledgeOptions.readTags && sessionKnowledgeOptions.readTags.length > 0) ||
      (sessionKnowledgeOptions.tags && sessionKnowledgeOptions.tags.length > 0));

  if (hasKnowledgeOpts && knowledgeService && sessionKnowledgeOptions) {
    const readTags = sessionKnowledgeOptions.readTags ?? sessionKnowledgeOptions.tags;
    const userQueryText = extractTextFromContent(userMessage.content);
    let targetKbs = sessionKnowledgeOptions.kbs;
    let effectiveTransform = sessionKnowledgeOptions.transformQuery;
    const fallbackTransform =
      sessionKnowledgeOptions.transformQuery ?? knowledgeService.config.transformQuery;

    if (sessionKnowledgeOptions.autoRoute) {
      const routeCfg =
        typeof sessionKnowledgeOptions.autoRoute === "object"
          ? sessionKnowledgeOptions.autoRoute
          : {};
      const candidateSources = knowledgeService.kb.listSources(sessionKnowledgeOptions.kbs);
      const { routed, transformedQuery } = await routeKnowledgeBasesWithFallback(
        candidateSources,
        {
          ...routeCfg,
          query: userQueryText,
          kbs: sessionKnowledgeOptions.kbs,
          history: sessionData.messages,
        },
        { transformQuery: fallbackTransform, readTags }
      );
      if (transformedQuery !== undefined) {
        effectiveTransform = () => transformedQuery;
      }
      targetKbs = routed.kbs;
    }

    const kbContext = await knowledgeService.buildContext({
      kbs: targetKbs,
      userId,
      readTags,
      query: userQueryText,
      history: sessionData.messages,
      limit: sessionKnowledgeOptions.limit,
      maxTokens: sessionKnowledgeOptions.maxTokens,
      prompt: sessionKnowledgeOptions.prompt ?? sessionData.systemContext,
      includeTOC: sessionKnowledgeOptions.includeTOC,
      fallbackOnNoMatch: sessionKnowledgeOptions.fallbackOnNoMatch,
      vectorSearch: sessionKnowledgeOptions.vectorSearch,
      transformQuery: effectiveTransform,
    });
    systemPrompt = kbContext.systemPrompt;
    const baseSysTokens = sessionData.systemContext ? estimator(sessionData.systemContext) : 0;
    const kbSysTokens = systemPrompt ? estimator(systemPrompt) : 0;
    reservedSystemTokens += Math.max(0, kbSysTokens - baseSysTokens);
    // Prevent global ResponseCache from leaking tenant-scoped knowledge across users
    if (readTags && readTags.length > 0) {
      customOptions = { ...customOptions, noCache: true };
    }
  }

  // Pre-compute inline memory extraction instruction and retrieve bounded memories
  // BEFORE contextBuilder.buildContext() so reservedSystemTokens keeps the full prompt within budget.
  let inlineMemoryInstruction: string | undefined;
  let retrievedMemoryContext: string | undefined;
  const injectionPosition =
    sessionMemoryOptions?.injectionPosition ??
    memoryManager?.config.injectionPosition ??
    DEFAULT_MEMORY_DEFAULTS.injectionPosition;

  if (memoryManager && resolvedMemoryTags) {
    const extractor = memoryManager.getExtractor(sessionMemoryOptions?.extractMode);
    const memoryHooks = getEffectiveMemoryHooks(memoryManager, sessionMemoryOptions);

    if (extractor.mode === "inline" && !skipInlineMemoryPrompt) {
      const instruction = extractor.buildInstruction({
        boundaryTags: getEffectiveBoundaryTags(memoryManager, sessionMemoryOptions),
        customExtractRules:
          sessionMemoryOptions?.customExtractRules ?? memoryManager.config.customExtractRules,
        extractPrompt: sessionMemoryOptions?.extractPrompt ?? memoryManager.config.extractPrompt,
        extractLanguage:
          sessionMemoryOptions?.extractLanguage ?? memoryManager.config.extractLanguage,
      });
      if (instruction) {
        inlineMemoryInstruction = instruction;
        reservedSystemTokens += estimator(instruction) + 2;
      }
      // Prevent ResponseCache from serving/storing responses containing inline memory blocks
      customOptions = { ...customOptions, noCache: true };
    }

    const retrievalOpts: MemoryRetrievalOptions = {
      ...memoryManager.config.retrieval,
      ...sessionMemoryOptions?.retrieval,
    };
    const retrieved = await memoryManager.retriever.retrieve({
      query: extractTextFromContent(userMessage.content),
      readTags: resolvedMemoryTags.readTags,
      previousUserText: getPreviousUserText(sessionData.messages, userMessage.id),
      userId,
      sessionId,
      options: retrievalOpts,
      hooks: memoryHooks,
    });

    if (retrieved.formattedContext) {
      retrievedMemoryContext = retrieved.formattedContext;
      reservedSystemTokens += estimator(retrieved.formattedContext) + 8;
    }
  }

  // Pre-compute optional public external cache (web_search + tool/MCP) inline instruction & pre-put RAG
  let inlineWebCacheInstruction: string | undefined;
  let retrievedExternalCacheContext: string | undefined;

  if (externalCache && sessionWebCacheOptions && sessionWebCacheOptions.enabled !== false) {
    if (sessionWebCacheOptions.inlineExtract !== false && !skipInlineMemoryPrompt) {
      inlineWebCacheInstruction = buildWebCacheExtractInstruction({
        boundaryTags: sessionWebCacheOptions.boundaryTags,
        customExtractRules: sessionWebCacheOptions.customExtractRules,
      });
      reservedSystemTokens += estimator(inlineWebCacheInstruction) + 2;
      if (sessionWebCacheOptions.noCache !== false) {
        customOptions = { ...customOptions, noCache: true };
      }
    }

    if (sessionWebCacheOptions.prePut !== false) {
      const prePut = externalCache.buildContext({
        query: extractTextFromContent(userMessage.content),
        history: sessionData.messages,
        limit: sessionWebCacheOptions.limit,
        maxTokens: sessionWebCacheOptions.maxTokens,
        minScore: sessionWebCacheOptions.minScore,
        expandHistoryMode: sessionWebCacheOptions.expandHistoryMode,
        skipRealtime: sessionWebCacheOptions.skipRealtime,
        includeStale: sessionWebCacheOptions.includeStale,
        sourceKinds: sessionWebCacheOptions.sourceKinds,
      });
      if (prePut.formattedContext) {
        retrievedExternalCacheContext = prePut.formattedContext;
        reservedSystemTokens += estimator(prePut.formattedContext) + 8;
      }
    }
  }

  if (contextBuilder) {
    const context = await contextBuilder.buildContext(sessionData, provider, {
      signal: options?.signal,
      reservedSystemTokens: reservedSystemTokens > 0 ? reservedSystemTokens : undefined,
    });
    requestMessages = context.messages;
    if (hasKnowledgeOpts) {
      if (sessionData.summary) {
        const summaryBlock = `[Previous Conversation Summary]\n${sessionData.summary}`;
        systemPrompt = systemPrompt ? `${systemPrompt}\n\n${summaryBlock}` : summaryBlock;
      }
    } else if (context.system !== undefined) {
      systemPrompt = context.system;
    }
    compacted = context.compacted;
    if (compacted) {
      safeInvokeHook(hooks?.onCompact, {
        userId,
        sessionId,
        compactedMessages: sessionData.compactedMessageCount ?? 0,
        totalMessages: sessionData.messages.length,
        summaryLength: sessionData.summary?.length ?? 0,
      });
    }
  } else {
    requestMessages = sessionData.messages.map((m) => toChatMessage(m));
    if (hasKnowledgeOpts && sessionData.summary) {
      const summaryBlock = `[Previous Conversation Summary]\n${sessionData.summary}`;
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${summaryBlock}` : summaryBlock;
    }
  }

  // Apply KV-cache-friendly memory prompt & retrieved context injection
  if (inlineWebCacheInstruction) {
    systemPrompt = systemPrompt
      ? `${systemPrompt}\n\n${inlineWebCacheInstruction}`
      : inlineWebCacheInstruction;
  }

  if (inlineMemoryInstruction) {
    systemPrompt = systemPrompt
      ? `${systemPrompt}\n\n${inlineMemoryInstruction}`
      : inlineMemoryInstruction;
  }

  if (retrievedExternalCacheContext) {
    const maxTokens = (contextBuilder as { maxContextTokens?: number } | undefined)
      ?.maxContextTokens;
    requestMessages = injectEphemeralMemoryIntoMessages(
      requestMessages,
      retrievedExternalCacheContext,
      maxTokens,
      systemPrompt,
      estimator
    );
  }

  if (retrievedMemoryContext) {
    if (injectionPosition === "ephemeral-context") {
      const maxTokens = (contextBuilder as { maxContextTokens?: number } | undefined)
        ?.maxContextTokens;
      requestMessages = injectEphemeralMemoryIntoMessages(
        requestMessages,
        retrievedMemoryContext,
        maxTokens,
        systemPrompt,
        estimator
      );
    } else {
      systemPrompt = systemPrompt
        ? `${systemPrompt}\n\n${retrievedMemoryContext}`
        : retrievedMemoryContext;
    }
  }

  return { requestMessages, systemPrompt, compacted, customOptions };
}
