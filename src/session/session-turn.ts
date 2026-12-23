import type { IProvider } from "../provider/provider.js";
import type { KnowledgeService } from "../knowledge/knowledge-service.js";
import type { MemoryManager } from "../memory/memory-manager.js";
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
  contextBuilder?: SessionContextBuilder;
  memoryManager?: MemoryManager;
  sessionMemoryOptions?: SessionMemoryOptions;
  resolvedMemoryTags?: ResolvedSessionTags;
  hooks?: AIClientHooks;
  options?: SessionChatOptions;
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
    contextBuilder,
    memoryManager,
    sessionMemoryOptions,
    resolvedMemoryTags,
    hooks,
    options,
  } = params;

  let requestMessages: ChatMessage[];
  let systemPrompt = sessionData.systemContext;
  let compacted = false;
  let customOptions = options?.customOptions;

  const hasKnowledgeOpts =
    knowledgeService &&
    sessionKnowledgeOptions &&
    ((sessionKnowledgeOptions.kbs && sessionKnowledgeOptions.kbs.length > 0) ||
      (sessionKnowledgeOptions.readTags && sessionKnowledgeOptions.readTags.length > 0) ||
      (sessionKnowledgeOptions.tags && sessionKnowledgeOptions.tags.length > 0));

  if (hasKnowledgeOpts && knowledgeService && sessionKnowledgeOptions) {
    const readTags = sessionKnowledgeOptions.readTags ?? sessionKnowledgeOptions.tags;
    const kbContext = await knowledgeService.buildContext({
      kbs: sessionKnowledgeOptions.kbs,
      userId,
      readTags,
      query: extractTextFromContent(userMessage.content),
      history: sessionData.messages,
      limit: sessionKnowledgeOptions.limit,
      maxTokens: sessionKnowledgeOptions.maxTokens,
      prompt: sessionKnowledgeOptions.prompt ?? sessionData.systemContext,
      includeTOC: sessionKnowledgeOptions.includeTOC,
      fallbackOnNoMatch: sessionKnowledgeOptions.fallbackOnNoMatch,
      vectorSearch: sessionKnowledgeOptions.vectorSearch,
    });
    systemPrompt = kbContext.systemPrompt;
    // Prevent global ResponseCache from leaking tenant-scoped knowledge across users
    if (readTags && readTags.length > 0) {
      customOptions = { ...customOptions, noCache: true };
    }
  }

  if (contextBuilder) {
    const context = await contextBuilder.buildContext(sessionData, provider);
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

  // Persistent memory retrieval + KV-cache-friendly injection
  if (memoryManager && resolvedMemoryTags) {
    const extractor = memoryManager.getExtractor(sessionMemoryOptions?.extractMode);
    const memoryHooks = getEffectiveMemoryHooks(memoryManager, sessionMemoryOptions);
    const injectionPosition =
      sessionMemoryOptions?.injectionPosition ??
      memoryManager.config.injectionPosition ??
      DEFAULT_MEMORY_DEFAULTS.injectionPosition;

    // 1. Append static extraction instruction to system tail (byte-identical across turns!)
    if (extractor.mode === "inline") {
      const instruction = extractor.buildInstruction({
        boundaryTags: getEffectiveBoundaryTags(memoryManager, sessionMemoryOptions),
        customExtractRules:
          sessionMemoryOptions?.customExtractRules ?? memoryManager.config.customExtractRules,
        extractPrompt: sessionMemoryOptions?.extractPrompt ?? memoryManager.config.extractPrompt,
      });
      if (instruction) {
        systemPrompt = systemPrompt ? `${systemPrompt}\n\n${instruction}` : instruction;
      }
      // Prevent ResponseCache from serving/storing responses containing inline memory blocks
      customOptions = { ...customOptions, noCache: true };
    }

    // 2. Retrieve bounded relevant memories across readTags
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

    // 3. Inject dynamic memories according to configured position
    if (retrieved.formattedContext) {
      if (injectionPosition === "ephemeral-context") {
        const maxTokens = (contextBuilder as { maxContextTokens?: number } | undefined)
          ?.maxContextTokens;
        requestMessages = injectEphemeralMemoryIntoMessages(
          requestMessages,
          retrieved.formattedContext,
          maxTokens,
          systemPrompt
        );
      } else {
        systemPrompt = systemPrompt
          ? `${systemPrompt}\n\n${retrieved.formattedContext}`
          : retrieved.formattedContext;
      }
    }
  }

  return { requestMessages, systemPrompt, compacted, customOptions };
}
