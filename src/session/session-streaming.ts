import type { IStorage } from "../storage/storage.js";
import type { IProvider } from "../provider/provider.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import { MemoryStreamFilter } from "../memory/memory-stream-filter.js";
import type { ExternalCacheService } from "../knowledge/external-cache-service.js";
import { createWebCacheStreamFilter } from "../knowledge/external-cache-extractor.js";
import type { SessionExternalCacheOptions } from "../types/external-cache.js";
import type { ResolvedSessionTags, SessionMemoryOptions } from "../types/memory.js";
import { extractTextFromContent, type Message, type MessageInput, type ToolCall } from "../types/message.js";
import type {
  ChatMessage,
  EndpointTarget,
  ProviderChunkResponse,
  ReasoningSetting,
  StreamSearchEvent,
  TargetInfo,
} from "../types/provider.js";
import type { SessionChatOptions, SessionData, ToolSpec } from "../types/session.js";
import type { AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { ConflictError } from "../types/errors.js";
import { sanitizeUnmatchedToolMessages } from "../provider/utils.js";
import { estimatePromptTokens, executeToolCallsBatch, prepareTools } from "./session-helpers.js";
import { getCommittedSessionVersion } from "./session-locks.js";
import { getEffectiveBoundaryTags, getEffectiveExtractMode } from "./session-memory.js";
import { normalizeMessageInput } from "./session-turn.js";
import type { SessionStateSnapshot } from "./session-json.js";

export interface OpenChatStreamDeps {
  userId: string;
  sessionId: string;
  storage: IStorage;
  provider: IProvider;
  hooks?: AIClientHooks;
  logger?: Logger;
  explicitPinnedTarget?: number | string | EndpointTarget;
  pinSessionOption?: boolean;
  defaultReasoning?: ReasoningSetting;
  defaultCacheControl?: boolean;
  defaultTools?: ToolSpec[];
  resolveTools?: (overrideTools?: ToolSpec[]) => Promise<ToolSpec[] | undefined>;
  defaultMaxToolRounds?: number;
  defaultParallelToolCalls?: boolean;
  defaultToolTimeoutMs?: number;
  defaultPersistToolsOnError?: boolean;
  memoryManager?: MemoryManager;
  sessionMemoryOptions?: SessionMemoryOptions;
  resolvedMemoryTags?: ResolvedSessionTags;
  externalCache?: ExternalCacheService;
  sessionWebCacheOptions?: SessionExternalCacheOptions;
  acquireLock: <T>(fn: () => Promise<T>) => Promise<T>;
  generateId: () => string;
  ensureLoaded: () => Promise<SessionData>;
  getLoadedData: () => SessionData | undefined;
  getLoadedVersion: () => number | undefined;
  snapshotState: (data: SessionData) => SessionStateSnapshot;
  restoreState: (data: SessionData, snap: SessionStateSnapshot) => void;
  persistSession: (data: SessionData) => Promise<void>;
  buildTurnRequest: (
    sessionData: SessionData,
    userMessage: Message,
    options?: SessionChatOptions
  ) => Promise<{
    requestMessages: ChatMessage[];
    systemPrompt?: string;
    compacted: boolean;
    customOptions?: Record<string, unknown>;
  }>;
  runPostTurnMemoryExtraction: (params: {
    userMessage: Message;
    assistantRawText?: string;
    extractedJsonText?: string | null;
    truncated?: boolean;
  }) => Promise<void>;
  recordActualUsage?: (estimatedPromptTokens: number, actualPromptTokens: number) => void;
  onSessionPersisted?: (data: SessionData) => void;
}

/**
 * Opens a streaming chat turn with inline memory filtering, lock-protected persistence,
 * `partialAssistant` recovery on error/abort/cancel, and lifecycle telemetry hooks.
 */
export async function openChatStream(
  deps: OpenChatStreamDeps,
  input: MessageInput,
  options?: SessionChatOptions
): Promise<{
  rawStream: AsyncIterable<ProviderChunkResponse>;
  cancelStream: () => void;
}> {
  return deps.acquireLock(async () => {
    const requestId = deps.generateId();
    const startedAt = Date.now();
    const sessionData = await deps.ensureLoaded();
    const baseSessionRef = sessionData;
    const baseVersion = deps.getLoadedVersion() ?? 0;
    const snapshot = deps.snapshotState(sessionData);

    const streamAbort = new AbortController();
    let consumerCancelled = false;
    const onParentAbort = () => {
      streamAbort.abort(options?.signal?.reason);
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        streamAbort.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    const cleanupAbortListener = () => {
      options?.signal?.removeEventListener("abort", onParentAbort);
    };

    const linkedOptions: SessionChatOptions = {
      ...options,
      signal: streamAbort.signal,
    };

    let requestStarted = false;
    let userMessage!: Message;
    let compacted = false;
    let stream: AsyncIterable<ProviderChunkResponse>;

    const effectiveTools = deps.resolveTools
      ? await deps.resolveTools(options?.tools)
      : (options?.tools ?? deps.defaultTools);
    const { toolDefs, toolMap } = prepareTools(effectiveTools);
    const effectiveReasoning = options?.reasoning ?? deps.defaultReasoning;
    const effectiveCacheControl = options?.cacheControl ?? deps.defaultCacheControl;
    const parallelToolCalls = options?.parallelToolCalls ?? deps.defaultParallelToolCalls ?? true;
    const toolTimeoutMs = options?.toolTimeoutMs ?? deps.defaultToolTimeoutMs;
    const maxToolRounds = options?.maxToolRounds ?? deps.defaultMaxToolRounds ?? 5;
    const hasExecutableTool = Array.from(toolMap.values()).some(
      (t) => typeof t.execute === "function"
    );
    const autoExecuteTools = Boolean(options?.autoExecuteTools) && hasExecutableTool && maxToolRounds > 0;
    const baseSystemPrompt = (() => {
      // Captured once per turn inside try block below
      return undefined as string | undefined;
    })();
    let turnSystemPrompt = baseSystemPrompt;
    let turnCustomOptions: Record<string, unknown> | undefined;
    let loopMessages: ChatMessage[] = [];

    try {
      userMessage = normalizeMessageInput(input, deps.generateId());
      sessionData.messages.push(userMessage);
      sessionData.updatedAt = Date.now();

      const turn = await deps.buildTurnRequest(sessionData, userMessage, linkedOptions);
      compacted = turn.compacted;
      turnSystemPrompt = turn.systemPrompt;
      turnCustomOptions = turn.customOptions;
      loopMessages = [...turn.requestMessages];

      requestStarted = true;
      safeInvokeHook(deps.hooks?.onRequestStart, {
        requestId,
        userId: deps.userId,
        sessionId: deps.sessionId,
        protocol: deps.provider.protocol,
        streaming: true,
        messageCount: loopMessages.length,
      });

      stream = await deps.provider.chatStream({
        messages: loopMessages,
        system: turnSystemPrompt,
        temperature: options?.temperature,
        maxTokens: options?.maxTokens,
        signal: streamAbort.signal,
        tools: toolDefs,
        toolChoice: options?.toolChoice,
        customOptions: turnCustomOptions,
        sessionId: deps.sessionId,
        userId: deps.userId,
        pinnedTarget: deps.explicitPinnedTarget,
        pinSession: deps.pinSessionOption,
        reasoning: effectiveReasoning,
        cacheControl: effectiveCacheControl,
      });
    } catch (err) {
      cleanupAbortListener();
      deps.restoreState(sessionData, snapshot);
      if (requestStarted) {
        safeInvokeHook(deps.hooks?.onRequestError, {
          requestId,
          userId: deps.userId,
          sessionId: deps.sessionId,
          protocol: deps.provider.protocol,
          streaming: true,
          durationMs: Date.now() - startedAt,
          error: err,
        });
      }
      throw err;
    }

    const useInlineFilter =
      Boolean(deps.memoryManager && deps.resolvedMemoryTags) &&
      getEffectiveExtractMode(deps.memoryManager, deps.sessionMemoryOptions) === "inline";
    const memoryFilter = useInlineFilter
      ? new MemoryStreamFilter(
          getEffectiveBoundaryTags(deps.memoryManager, deps.sessionMemoryOptions)
        )
      : null;

    const useWebCacheFilter = Boolean(
      deps.externalCache &&
        deps.sessionWebCacheOptions &&
        deps.sessionWebCacheOptions.enabled !== false &&
        deps.sessionWebCacheOptions.inlineExtract !== false
    );
    const webCacheFilter = useWebCacheFilter
      ? createWebCacheStreamFilter(deps.sessionWebCacheOptions?.boundaryTags)
      : null;

    const isSessionStillCurrent = (): boolean => {
      if (deps.getLoadedData() !== baseSessionRef) {
        return false;
      }
      const committedVersion = getCommittedSessionVersion(
        deps.storage,
        deps.userId,
        deps.sessionId
      );
      if (committedVersion !== undefined && committedVersion !== baseVersion) {
        return false;
      }
      return true;
    };

    const rawStream = (async function* () {
      let fullContent = "";
      let toolRounds = 0;
      let totalToolCalls = 0;
      let finalUsage: ProviderChunkResponse["usage"];
      let finalToolCalls: ToolCall[] | undefined;
      let finalStopReason: string | undefined;
      let finalTarget: TargetInfo | undefined;
      const accumulatedCitations = new Map<string, NonNullable<ProviderChunkResponse["citations"]>[number]>();
      const accumulatedSearchEvents = new Map<string, StreamSearchEvent>();
      let lastRaw: unknown;
      let wasCached = false;
      let completed = false;
      let failed = false;
      let persistAttempted = false;
      let persisted = false;
      let cancelEmitted = false;
      let currentStream = stream;

      try {
        while (true) {
          let roundContent = "";
          let roundToolCalls: ToolCall[] | undefined;
          let roundStopReason: string | undefined;
          let roundDoneChunk: ProviderChunkResponse | undefined;

          for await (const chunk of currentStream) {
            if (chunk.usage) {
              finalUsage = chunk.usage;
            }
            if (chunk.toolCalls && chunk.toolCalls.length > 0) {
              roundToolCalls = chunk.toolCalls;
              finalToolCalls = chunk.toolCalls;
            }
            if (chunk.stopReason) {
              roundStopReason = chunk.stopReason;
              finalStopReason = chunk.stopReason;
            }
            if (chunk.target) {
              finalTarget = chunk.target;
            }
            if (chunk.searchEvent?.callId) {
              const prevEv = accumulatedSearchEvents.get(chunk.searchEvent.callId);
              if (!prevEv) {
                accumulatedSearchEvents.set(chunk.searchEvent.callId, { ...chunk.searchEvent });
              } else {
                const mergedQueries = Array.from(
                  new Set([
                    ...(prevEv.queries ?? (prevEv.query ? [prevEv.query] : [])),
                    ...(chunk.searchEvent.queries ?? (chunk.searchEvent.query ? [chunk.searchEvent.query] : [])),
                  ])
                );
                const mergedSources = new Map<string, { url: string; title?: string }>();
                for (const s of [...(prevEv.sources ?? []), ...(chunk.searchEvent.sources ?? [])]) {
                  if (s?.url) mergedSources.set(s.url, s);
                }
                accumulatedSearchEvents.set(chunk.searchEvent.callId, {
                  ...prevEv,
                  ...chunk.searchEvent,
                  ...(mergedQueries.length > 0 ? { query: mergedQueries[0], queries: mergedQueries } : {}),
                  ...(mergedSources.size > 0 ? { sources: Array.from(mergedSources.values()) } : {}),
                });
              }
            }
            if (chunk.citations?.length) {
              for (const cit of chunk.citations) {
                if (cit?.url && !accumulatedCitations.has(cit.url)) {
                  accumulatedCitations.set(cit.url, cit);
                }
              }
            }
            if (chunk.raw !== undefined) {
              lastRaw = chunk.raw;
            }
            if (chunk.cached) {
              wasCached = true;
            }

            if (autoExecuteTools && chunk.done) {
              // Defer final `done: true` until we know whether another tool round follows
              roundDoneChunk = chunk;
              continue;
            }

            if (memoryFilter || webCacheFilter) {
              let safeDelta = chunk.delta ?? "";
              if (memoryFilter && safeDelta) {
                safeDelta = memoryFilter.push(safeDelta);
              }
              if (webCacheFilter && safeDelta) {
                safeDelta = webCacheFilter.push(safeDelta);
              }
              if (safeDelta) {
                roundContent += safeDelta;
                fullContent += safeDelta;
              }
              if (
                safeDelta ||
                chunk.reasoning ||
                chunk.done ||
                chunk.usage ||
                chunk.toolCalls?.length ||
                chunk.searchEvent ||
                chunk.citations?.length
              ) {
                yield {
                  ...chunk,
                  delta: safeDelta,
                };
              }
            } else {
              if (chunk.delta) {
                roundContent += chunk.delta;
                fullContent += chunk.delta;
              }
              yield chunk;
            }
          }

          const canExecuteNextRound =
            autoExecuteTools &&
            Boolean(roundToolCalls && roundToolCalls.length > 0) &&
            toolRounds < maxToolRounds &&
            roundToolCalls!.some((tc) => typeof toolMap.get(tc.name)?.execute === "function");

          if (!canExecuteNextRound) {
            if (autoExecuteTools && roundDoneChunk) {
              const finalCitations =
                accumulatedCitations.size > 0
                  ? Array.from(accumulatedCitations.values())
                  : roundDoneChunk.citations;
              yield {
                ...roundDoneChunk,
                usage: finalUsage ?? roundDoneChunk.usage,
                toolCalls: finalToolCalls ?? roundDoneChunk.toolCalls,
                ...(finalCitations ? { citations: finalCitations } : {}),
                stopReason: roundStopReason ?? finalStopReason ?? roundDoneChunk.stopReason,
                target: finalTarget ?? roundDoneChunk.target,
              };
            }
            break;
          }

          // Record assistant tool-call message and execute each tool call sequentially
          const assistantCallMsg: Message = {
            id: deps.generateId(),
            role: "assistant",
            content: roundContent,
            toolCalls: roundToolCalls,
            createdAt: Date.now(),
          };
          sessionData.messages.push(assistantCallMsg);
          loopMessages.push({
            role: "assistant",
            content: roundContent,
            toolCalls: roundToolCalls,
          });

          toolRounds++;
          fullContent = "";
          finalToolCalls = undefined;

          for (const call of roundToolCalls!) {
            totalToolCalls++;
            yield {
              delta: "",
              role: "assistant" as const,
              done: false,
              target: finalTarget,
              toolEvent: {
                type: "call" as const,
                round: toolRounds,
                call,
              },
            };
          }

          const batchResults = await executeToolCallsBatch({
            calls: roundToolCalls!,
            toolMap,
            round: toolRounds,
            userId: deps.userId,
            sessionId: deps.sessionId,
            parallel: parallelToolCalls,
            timeoutMs: toolTimeoutMs,
            signal: streamAbort.signal,
            externalCache: deps.externalCache,
            hooks: deps.hooks,
            logger: deps.logger,
          });

          for (const res of batchResults) {
            yield {
              delta: "",
              role: "assistant" as const,
              done: false,
              target: finalTarget,
              toolEvent: {
                type: "result" as const,
                round: toolRounds,
                call: res.call,
                result: res.error ? undefined : res.serialized,
                error: res.error,
                durationMs: res.durationMs,
              },
            };

            const toolMsg: Message = {
              id: deps.generateId(),
              role: "tool",
              toolCallId: res.call.id,
              name: res.call.name,
              content: res.serialized,
              createdAt: Date.now(),
            };
            sessionData.messages.push(toolMsg);
            loopMessages.push({
              role: "tool",
              toolCallId: res.call.id,
              name: res.call.name,
              content: res.serialized,
            });
          }

          sessionData.updatedAt = Date.now();
          currentStream = await deps.provider.chatStream({
            messages: loopMessages,
            system: turnSystemPrompt,
            temperature: options?.temperature,
            maxTokens: options?.maxTokens,
            signal: streamAbort.signal,
            tools: toolDefs,
            // Switch forced toolChoice back to "auto" after round 0, and force "none" once
            // maxToolRounds batches finish so the model synthesizes a final text answer.
            toolChoice:
              options?.toolChoice === "none" || (toolRounds >= maxToolRounds && maxToolRounds > 0)
                ? "none"
                : "auto",
            customOptions: turnCustomOptions,
            sessionId: deps.sessionId,
            userId: deps.userId,
            pinnedTarget: deps.explicitPinnedTarget,
            pinSession: deps.pinSessionOption,
            reasoning: effectiveReasoning,
            cacheControl: effectiveCacheControl,
          });
        }

        let capturedJson: string | null = null;
        let truncated = false;
        let webCacheCapturedJson: string | null = null;
        let webCacheTruncated = false;
        let flushedChunk: ProviderChunkResponse | undefined;
        let flushedTail = "";

        if (memoryFilter) {
          const { flushed, result } = memoryFilter.finish();
          flushedTail = flushed;
          if (!webCacheFilter) {
            fullContent = result.cleanText;
          }
          capturedJson = result.capturedJson;
          truncated = result.truncated;
        }
        if (webCacheFilter) {
          const fedFromMemory = flushedTail ? webCacheFilter.push(flushedTail) : "";
          const { flushed, result } = webCacheFilter.finish();
          flushedTail = fedFromMemory + flushed;
          fullContent = result.cleanText;
          webCacheCapturedJson = result.capturedJson;
          webCacheTruncated = result.truncated;
        }
        if (flushedTail) {
          flushedChunk = {
            delta: flushedTail,
            role: "assistant" as const,
            done: false,
            target: finalTarget,
            raw: lastRaw,
          };
        }

        // Persist BEFORE yielding any final `flushed` chunk so a consumer breaking
        // right after the last delta never misclassifies the turn as cancelled.
        await deps.acquireLock(async () => {
          if (!isSessionStillCurrent()) {
            deps.logger?.warn?.(
              "Skipping stream persistence because session was concurrently modified or deleted",
              { sessionId: deps.sessionId, userId: deps.userId }
            );
            return;
          }
          const hitMaxToolRounds = Boolean(
            autoExecuteTools &&
            finalToolCalls &&
            finalToolCalls.length > 0 &&
            toolRounds >= maxToolRounds &&
            maxToolRounds > 0 &&
            finalToolCalls.some((tc) => typeof toolMap.get(tc.name)?.execute === "function")
          );

          const assistantMessage: Message = {
            id: deps.generateId(),
            role: "assistant",
            content: fullContent,
            toolCalls: hitMaxToolRounds ? undefined : finalToolCalls,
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

          persistAttempted = true;
          await deps.persistSession(sessionData);
          persisted = true;
        });

        completed = true;

        try {
          deps.onSessionPersisted?.(sessionData);
        } catch {
          // fail-open recall indexing hook
        }

        if (finalUsage?.promptTokens && deps.recordActualUsage) {
          deps.recordActualUsage(
            estimatePromptTokens(turnSystemPrompt, loopMessages),
            finalUsage.promptTokens
          );
        }

        safeInvokeHook(deps.hooks?.onRequestEnd, {
          requestId,
          userId: deps.userId,
          sessionId: deps.sessionId,
          protocol: deps.provider.protocol,
          streaming: true,
          durationMs: Date.now() - startedAt,
          usage: finalUsage,
          cached: wasCached || Boolean((lastRaw as Record<string, unknown> | undefined)?.cached),
          compacted,
          target: finalTarget,
          toolCallCount: totalToolCalls,
        });

        if (deps.memoryManager && deps.resolvedMemoryTags && !truncated) {
          await deps.runPostTurnMemoryExtraction({
            userMessage,
            assistantRawText: fullContent,
            extractedJsonText: capturedJson,
            truncated: false,
          });
        } else if (deps.memoryManager && deps.resolvedMemoryTags && truncated) {
          await deps.runPostTurnMemoryExtraction({
            userMessage,
            assistantRawText: fullContent,
            extractedJsonText: null,
            truncated: true,
          });
        }

        if (
          deps.externalCache &&
          useWebCacheFilter &&
          webCacheCapturedJson &&
          !webCacheTruncated
        ) {
          deps.externalCache.saveWebSearchResult({
            capturedJson: webCacheCapturedJson,
            truncated: false,
            userQuery: extractTextFromContent(userMessage.content),
            searchEvents:
              accumulatedSearchEvents.size > 0
                ? Array.from(accumulatedSearchEvents.values())
                : undefined,
            citations:
              accumulatedCitations.size > 0
                ? Array.from(accumulatedCitations.values())
                : undefined,
            ttlOverrides: deps.sessionWebCacheOptions?.ttlOverrides,
          });
        }

        if (flushedChunk) {
          yield flushedChunk;
        }
      } catch (err) {
        if (memoryFilter) {
          // Swallow any unclosed memory JSON on abort/error
          const { result } = memoryFilter.finish();
          fullContent = result.cleanText;
        }
        if (webCacheFilter) {
          const { result } = webCacheFilter.finish();
          fullContent = result.cleanText;
        }
        const isAbort =
          (err instanceof Error && err.name === "AbortError") || streamAbort.signal.aborted;

        if (consumerCancelled && !persistAttempted && !persisted) {
          // Consumer actively cancelled via ReadableStream.cancel() or HTTP disconnect;
          // let finally handle cancellation semantics via onRequestCancel.
          return;
        }

        failed = true;

        await deps.acquireLock(async () => {
          if (err instanceof ConflictError) {
            // persistSession() already discarded stale cache
            return;
          }
          if (persistAttempted && !persisted) {
            // persistSession() threw a transient StorageError; restore snapshot instead of
            // appending a duplicate partialAssistant message.
            if (isSessionStillCurrent()) {
              deps.restoreState(sessionData, snapshot);
            }
            return;
          }
          if (persisted || !isSessionStillCurrent()) {
            return;
          }
          const shouldPersistTools =
            toolRounds > 0 && (options?.persistToolsOnError ?? deps.defaultPersistToolsOnError ?? true);
          if (shouldPersistTools) {
            sessionData.messages = sanitizeUnmatchedToolMessages(sessionData.messages);
            sessionData.updatedAt = Date.now();
            await deps.persistSession(sessionData).catch((persistErr) => {
              if (!(persistErr instanceof ConflictError)) {
                deps.restoreState(sessionData, snapshot);
              }
            });
          } else if (fullContent.length === 0 && !isAbort) {
            deps.restoreState(sessionData, snapshot);
          } else {
            // Strip any dangling tool calls left behind by an aborted mid-round turn
            sessionData.messages = sanitizeUnmatchedToolMessages(sessionData.messages);
            // Keep user message and record partial assistant turn
            const partialAssistant: Message = {
              id: deps.generateId(),
              role: "assistant",
              content: fullContent,
              createdAt: Date.now(),
              metadata: { interrupted: true, aborted: Boolean(isAbort) },
            };
            sessionData.messages.push(partialAssistant);
            sessionData.updatedAt = Date.now();
            await deps.persistSession(sessionData).catch((persistErr) => {
              if (!(persistErr instanceof ConflictError)) {
                deps.restoreState(sessionData, snapshot);
              }
            });
          }
        });

        safeInvokeHook(deps.hooks?.onRequestError, {
          requestId,
          userId: deps.userId,
          sessionId: deps.sessionId,
          protocol: deps.provider.protocol,
          streaming: true,
          durationMs: Date.now() - startedAt,
          error: err,
        });
        throw err;
      } finally {
        cleanupAbortListener();
        // Handle early consumer cancellation (`break` / `return` out of `for await` or stream cancel)
        if (!completed && !failed) {
          if (memoryFilter) {
            const { result } = memoryFilter.finish();
            fullContent = result.cleanText;
          }
          const isAbort = Boolean(options?.signal?.aborted);
          await deps.acquireLock(async () => {
            if (persistAttempted || persisted || !isSessionStillCurrent()) {
              return;
            }
            const userIdx = sessionData.messages.findIndex((m) => m.id === userMessage.id);
            if (userIdx === -1) {
              return;
            }
            if (fullContent.length === 0 && !isAbort) {
              deps.restoreState(sessionData, snapshot);
            } else {
              // Strip any dangling tool calls left behind by an aborted mid-round turn
              sessionData.messages = sanitizeUnmatchedToolMessages(sessionData.messages);
              const partialAssistant: Message = {
                id: deps.generateId(),
                role: "assistant",
                content: fullContent,
                createdAt: Date.now(),
                metadata: { interrupted: true, cancelled: true, aborted: isAbort },
              };
              sessionData.messages.push(partialAssistant);
              sessionData.updatedAt = Date.now();
              await deps.persistSession(sessionData).catch((persistErr) => {
                if (!(persistErr instanceof ConflictError)) {
                  deps.restoreState(sessionData, snapshot);
                }
              });
            }
          });

          if (!cancelEmitted) {
            cancelEmitted = true;
            safeInvokeHook(deps.hooks?.onRequestCancel, {
              requestId,
              userId: deps.userId,
              sessionId: deps.sessionId,
              protocol: deps.provider.protocol,
              streaming: true,
              durationMs: Date.now() - startedAt,
              error: options?.signal?.reason ?? new Error("Stream cancelled by consumer"),
            });
          }
        }
      }
    })();

    return {
      rawStream,
      cancelStream: () => {
        consumerCancelled = true;
        streamAbort.abort(new Error("Stream cancelled by consumer"));
      },
    };
  });
}
