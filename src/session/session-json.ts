import type { IProvider } from "../provider/provider.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import { stripMemoryBlock } from "../memory/memory-stream-filter.js";
import type { ResolvedSessionTags, SessionMemoryOptions } from "../types/memory.js";
import { type Message, type MessageInput, toChatMessage } from "../types/message.js";
import type { ChatMessage, EndpointTarget, ReasoningSetting, ResponseFormat } from "../types/provider.js";
import type {
  PinnedTargetInfo,
  SessionChatOptions,
  SessionData,
  SessionJsonOptions,
  SessionJsonResult,
} from "../types/session.js";
import type { AIClientHooks } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { ConflictError, InvalidRequestError } from "../types/errors.js";
import { estimatePromptTokens, prepareTools } from "./session-helpers.js";
import { getEffectiveBoundaryTags, getEffectiveExtractMode } from "./session-memory.js";
import { normalizeMessageInput } from "./session-turn.js";

export interface SessionStateSnapshot {
  messageCount: number;
  summary?: string;
  compactedMessageCount?: number;
  lastCompactedMessageId?: string;
  pinnedTarget?: PinnedTargetInfo;
  updatedAt: number;
}

export interface ChatJsonDeps {
  userId: string;
  sessionId: string;
  provider: IProvider;
  hooks?: AIClientHooks;
  explicitPinnedTarget?: number | string | EndpointTarget;
  pinSessionOption?: boolean;
  defaultReasoning?: ReasoningSetting;
  defaultCacheControl?: boolean;
  memoryManager?: MemoryManager;
  sessionMemoryOptions?: SessionMemoryOptions;
  resolvedMemoryTags?: ResolvedSessionTags;
  acquireLock: <T>(fn: () => Promise<T>) => Promise<T>;
  generateId: () => string;
  ensureLoaded: () => Promise<SessionData>;
  snapshotState: (data: SessionData) => SessionStateSnapshot;
  restoreState: (data: SessionData, snap: SessionStateSnapshot) => void;
  persistSession: (data: SessionData) => Promise<void>;
  recordActualUsage?: (estimatedPromptTokens: number, actualPromptTokens: number) => void;
  buildTurnRequest: (
    sessionData: SessionData,
    userMessage: Message,
    options?: SessionChatOptions,
    extra?: { skipInlineMemoryPrompt?: boolean }
  ) => Promise<{
    requestMessages: ChatMessage[];
    systemPrompt?: string;
    compacted: boolean;
    customOptions?: Record<string, unknown>;
  }>;
}

/**
 * Tolerantly parses an LLM-emitted JSON value (object, array, or primitive).
 * Strips markdown code fences, recovers outermost `{...}` or `[...]` blocks when prose leaks,
 * and retries after removing trailing commas.
 */
export function parseTolerantJson(
  raw: string
): { ok: true; data: unknown } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "string") {
    return { ok: false, reason: "Empty JSON response" };
  }

  let cleaned = raw.trim();
  if (cleaned.length === 0) {
    return { ok: false, reason: "Empty JSON response" };
  }

  // Strip wrapping ```json ... ``` fences if present
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  const tryParse = (
    candidate: string
  ): { ok: true; data: unknown } | { ok: false; error: unknown } => {
    try {
      return { ok: true, data: JSON.parse(candidate) };
    } catch {
      try {
        return { ok: true, data: JSON.parse(candidate.replace(/,\s*([}\]])/g, "$1")) };
      } catch (err) {
        return { ok: false, error: err };
      }
    }
  };

  // Try direct parse first (handles primitives, clean objects, clean arrays)
  const direct = tryParse(cleaned);
  if (direct.ok) {
    return { ok: true, data: direct.data };
  }

  // Fallback: extract outermost JSON container ({...} or [...]), whichever appears first
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  const firstBracket = cleaned.indexOf("[");
  const lastBracket = cleaned.lastIndexOf("]");

  const hasObj = firstBrace !== -1 && lastBrace > firstBrace;
  const hasArr = firstBracket !== -1 && lastBracket > firstBracket;

  const candidates: string[] = [];
  if (hasObj && hasArr) {
    if (firstBrace < firstBracket) {
      candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
      candidates.push(cleaned.slice(firstBracket, lastBracket + 1));
    } else {
      candidates.push(cleaned.slice(firstBracket, lastBracket + 1));
      candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
    }
  } else if (hasObj) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  } else if (hasArr) {
    candidates.push(cleaned.slice(firstBracket, lastBracket + 1));
  }

  for (const candidate of candidates) {
    const attempt = tryParse(candidate);
    if (attempt.ok) {
      return { ok: true, data: attempt.data };
    }
  }

  return {
    ok: false,
    reason: `Malformed JSON: ${direct.error instanceof Error ? direct.error.message : String(direct.error)}`,
  };
}

/**
 * Executes a structured JSON turn with ephemeral schema instructions, tolerant parsing,
 * optional validation, and bounded corrective retries.
 */
export async function runChatJson<T = Record<string, unknown>>(
  deps: ChatJsonDeps,
  input: MessageInput,
  options?: SessionJsonOptions<T>
): Promise<SessionJsonResult<T>> {
  return deps.acquireLock(async () => {
    const requestId = deps.generateId();
    const startedAt = Date.now();
    const maxParseRetries = Math.max(0, options?.maxParseRetries ?? 1);
    const schemaBlock = options?.schema
      ? `\nMatch this JSON Schema strictly:\n${JSON.stringify(options.schema)}`
      : "";
    const jsonInstruction =
      `Respond ONLY with a valid JSON value (no prose or explanation outside JSON).${schemaBlock}`;

    const sessionData = await deps.ensureLoaded();
    const snapshot = deps.snapshotState(sessionData);
    let requestStarted = false;

    try {
      const userMessage = normalizeMessageInput(input, deps.generateId());

      // Persist ONLY the clean user prompt without verbose JSON schema instructions
      sessionData.messages.push(userMessage);
      sessionData.updatedAt = Date.now();

      const responseFormat: ResponseFormat | undefined =
        options?.structuredOutput === "none"
          ? undefined
          : options?.schema
            ? {
                type: "json_schema",
                name: options.schemaName ?? "response",
                schema: options.schema,
                strict: options.strict ?? false,
              }
            : { type: "json_object" };

      const {
        requestMessages,
        systemPrompt,
        compacted,
        customOptions: turnCustomOptions,
      } = await deps.buildTurnRequest(
        sessionData,
        userMessage,
        { ...options, customOptions: { ...options?.customOptions, noCache: true } },
        { skipInlineMemoryPrompt: true }
      );
      const effectiveCustomOptions = { ...turnCustomOptions, noCache: true };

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

      // Do not pass session defaultTools (which may carry `execute` handlers) unless explicitly provided
      const { toolDefs } = prepareTools(options?.tools);
      const effectiveReasoning = options?.reasoning ?? deps.defaultReasoning;
      const effectiveCacheControl = options?.cacheControl ?? deps.defaultCacheControl;

      requestStarted = true;
      safeInvokeHook(deps.hooks?.onRequestStart, {
        requestId,
        userId: deps.userId,
        sessionId: deps.sessionId,
        protocol: deps.provider.protocol,
        streaming: false,
        messageCount: loopMessages.length,
      });

      let lastError: string | undefined;
      for (let attempt = 0; attempt <= maxParseRetries; attempt++) {
        const response = await deps.provider.chat({
          messages: loopMessages,
          system: systemPrompt,
          temperature: options?.temperature,
          maxTokens: options?.maxTokens,
          signal: options?.signal,
          tools: toolDefs,
          toolChoice: options?.toolChoice,
          customOptions: effectiveCustomOptions,
          sessionId: deps.sessionId,
          userId: deps.userId,
          pinnedTarget: deps.explicitPinnedTarget,
          pinSession: deps.pinSessionOption,
          reasoning: effectiveReasoning,
          cacheControl: effectiveCacheControl,
          responseFormat,
        });

        let cleanContent = response.content;
        if (
          deps.memoryManager &&
          deps.resolvedMemoryTags &&
          getEffectiveExtractMode(deps.memoryManager, deps.sessionMemoryOptions) === "inline"
        ) {
          cleanContent = stripMemoryBlock(
            response.content,
            getEffectiveBoundaryTags(deps.memoryManager, deps.sessionMemoryOptions)
          ).cleanText;
        }

        const parsed = parseTolerantJson(cleanContent);
        if (parsed.ok) {
          try {
            const validated = options?.validate
              ? options.validate(parsed.data)
              : (parsed.data as T);

            const assistantMessage: Message = {
              id: deps.generateId(),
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

            await deps.persistSession(sessionData);

            if (response.usage?.promptTokens && deps.recordActualUsage) {
              deps.recordActualUsage(
                estimatePromptTokens(systemPrompt, loopMessages),
                response.usage.promptTokens
              );
            }

            const cached = Boolean(
              response.cached ?? (response.raw as Record<string, unknown> | undefined)?.cached
            );
            safeInvokeHook(deps.hooks?.onRequestEnd, {
              requestId,
              userId: deps.userId,
              sessionId: deps.sessionId,
              protocol: deps.provider.protocol,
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
      if (!(err instanceof ConflictError)) {
        deps.restoreState(sessionData, snapshot);
      }
      if (requestStarted) {
        safeInvokeHook(deps.hooks?.onRequestError, {
          requestId,
          userId: deps.userId,
          sessionId: deps.sessionId,
          protocol: deps.provider.protocol,
          streaming: false,
          durationMs: Date.now() - startedAt,
          error: err,
        });
      }
      throw err;
    }
  });
}
