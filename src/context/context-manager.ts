import type { IProvider } from "../provider/provider.js";
import type { SessionData } from "../types/session.js";
import type { ChatMessage } from "../types/provider.js";
import type { SessionContextBuilder } from "../session/session.js";
import { toChatMessage } from "../types/message.js";
import { InvalidRequestError } from "../types/errors.js";
import {
  defaultTokenEstimator,
  estimateMessageTokens,
  type TokenEstimatorFn,
} from "./token-estimator.js";
import { summarizeConversation } from "../compact/compact-strategy.js";
import { pruneHistoricalImages } from "./image-trimmer.js";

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

export interface ContextManagerOptions {
  /**
   * Maximum token limit for the context window. Defaults to 4096.
   */
  maxContextTokens?: number;

  /**
   * Ratio of maxContextTokens that triggers automatic compaction (0.0 to 1.0). Defaults to 0.75.
   */
  compactThresholdRatio?: number;

  /**
   * Explicit token count threshold that triggers compaction. If specified, overrides compactThresholdRatio.
   */
  compactThresholdTokens?: number;

  /**
   * Number of recent messages to always retain uncompacted. Defaults to 4 (must be >= 2).
   */
  keepRecentMessages?: number;

  /**
   * Whether to automatically perform compaction when threshold is exceeded. Defaults to true.
   */
  autoCompact?: boolean;

  /**
   * Custom token estimator function.
   */
  tokenEstimator?: TokenEstimatorFn;

  /**
   * Custom summarization prompt template.
   */
  compactPrompt?: string;

  /**
   * Optional cap on how many recent image-bearing messages keep their full image payloads
   * in the projected request sent to the LLM. Older images are replaced with lightweight
   * text placeholders without mutating persisted session history.
   */
  keepRecentImageMessages?: number;

  /**
   * Placeholder text used when older image parts are omitted via `keepRecentImageMessages`.
   * Defaults to `"[image omitted from earlier turn]"`.
   */
  omittedImagePlaceholder?: string;
}

/**
 * ContextManager projects Session history into an optimal token-budgeted Context window
 * and orchestrates automatic compaction when conversation approaches limits.
 */
export class ContextManager implements SessionContextBuilder {
  public readonly maxContextTokens: number;
  public readonly compactThresholdTokens: number;
  public readonly keepRecentMessages: number;
  public readonly autoCompact: boolean;
  public readonly tokenEstimator: TokenEstimatorFn;
  private readonly compactPrompt?: string;
  private readonly keepRecentImageMessages?: number;
  private readonly omittedImagePlaceholder?: string;
  private readonly messageTokensCache = new WeakMap<object, number>();
  private readonly calibrationFactors = new Map<string, number>();
  private readonly maxCalibrationEntries = 1000;

  constructor(options: ContextManagerOptions = {}) {
    const rawMax = options.maxContextTokens ?? 4096;
    if (!Number.isFinite(rawMax) || rawMax <= 0) {
      throw new InvalidRequestError("maxContextTokens must be a positive finite number");
    }
    this.maxContextTokens = Math.floor(rawMax);

    const rawKeep = options.keepRecentMessages ?? 4;
    if (!Number.isFinite(rawKeep) || rawKeep < 0) {
      throw new InvalidRequestError("keepRecentMessages must be a non-negative finite number");
    }
    this.keepRecentMessages = Math.max(2, Math.floor(rawKeep));

    this.autoCompact = options.autoCompact ?? true;
    this.tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
    this.compactPrompt = options.compactPrompt;
    this.keepRecentImageMessages = options.keepRecentImageMessages;
    this.omittedImagePlaceholder = options.omittedImagePlaceholder;

    if (options.compactThresholdTokens !== undefined) {
      if (!Number.isFinite(options.compactThresholdTokens) || options.compactThresholdTokens <= 0) {
        throw new InvalidRequestError("compactThresholdTokens must be a positive finite number");
      }
      this.compactThresholdTokens = Math.floor(options.compactThresholdTokens);
    } else {
      const ratio = options.compactThresholdRatio ?? 0.75;
      if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
        throw new InvalidRequestError("compactThresholdRatio must be a finite number in (0, 1]");
      }
      this.compactThresholdTokens = Math.floor(this.maxContextTokens * ratio);
    }
  }

  /**
   * Records the provider-reported prompt token count against the heuristic estimate for a session,
   * updating a clamped exponential moving average calibration factor (`[0.5, 2.5]`).
   */
  recordActualUsage(estimatedPromptTokens: number, actualPromptTokens: number, sessionKey?: string): void {
    if (
      !sessionKey ||
      !Number.isFinite(estimatedPromptTokens) ||
      !Number.isFinite(actualPromptTokens) ||
      estimatedPromptTokens < 32 ||
      actualPromptTokens < 32
    ) {
      return;
    }
    const sampleRatio = Math.max(0.5, Math.min(2.5, actualPromptTokens / estimatedPromptTokens));
    const prev = this.calibrationFactors.get(sessionKey);
    const next = prev === undefined ? sampleRatio : prev * 0.7 + sampleRatio * 0.3;
    const clamped = Math.max(0.5, Math.min(2.5, next));

    if (this.calibrationFactors.has(sessionKey)) {
      this.calibrationFactors.delete(sessionKey);
    } else if (this.calibrationFactors.size >= this.maxCalibrationEntries) {
      const oldest = this.calibrationFactors.keys().next().value;
      if (oldest !== undefined) this.calibrationFactors.delete(oldest);
    }
    this.calibrationFactors.set(sessionKey, clamped);
  }

  /**
   * Returns the current heuristic token calibration multiplier for a session (defaults to `1`).
   */
  getCalibrationFactor(sessionKey?: string): number {
    if (!sessionKey) return 1;
    return this.calibrationFactors.get(sessionKey) ?? 1;
  }

  private getSessionCalibrationKey(session: SessionData): string {
    return `${session.userId}\0${session.sessionId}`;
  }

  private getMessageTokens(msg: { role: string; content: unknown }): number {
    const cached = this.messageTokensCache.get(msg);
    if (cached !== undefined) {
      return cached;
    }
    const tokens = estimateMessageTokens(msg, this.tokenEstimator);
    this.messageTokensCache.set(msg, tokens);
    return tokens;
  }

  /**
   * Resolves how many leading messages have already been incorporated into `session.summary`.
   */
  private getCompactedCount(session: SessionData): number {
    if (!session.summary) {
      return 0;
    }

    if (session.lastCompactedMessageId) {
      const idx = session.messages.findIndex((m) => m.id === session.lastCompactedMessageId);
      if (idx !== -1) {
        return idx + 1;
      }
    }

    if (typeof session.compactedMessageCount === "number" && Number.isFinite(session.compactedMessageCount)) {
      return Math.max(0, Math.min(Math.floor(session.compactedMessageCount), session.messages.length));
    }

    return 0;
  }

  /**
   * Estimate token usage for current session state.
   * `totalTokens` reflects the active prompt budget (system + summary + uncompacted messages).
   */
  calculateSessionTokens(
    session: SessionData,
    systemOverride?: string
  ): {
    systemTokens: number;
    summaryTokens: number;
    messagesTokens: number;
    uncompactedMessagesTokens: number;
    totalTokens: number;
  } {
    const calibration = this.getCalibrationFactor(this.getSessionCalibrationKey(session));
    const effectiveSystem =
      systemOverride !== undefined ? systemOverride : session.systemContext;
    const rawSystemTokens = effectiveSystem
      ? this.tokenEstimator(effectiveSystem)
      : 0;
    const systemTokens = Math.ceil(rawSystemTokens * calibration);

    const rawSummaryTokens = session.summary
      ? this.tokenEstimator(session.summary) + 10 // extra overhead for summary framing
      : 0;
    const summaryTokens = Math.ceil(rawSummaryTokens * calibration);

    const compactedCount = this.getCompactedCount(session);
    let rawMessagesTokens = 0;
    let rawUncompactedMessagesTokens = 0;
    for (let i = 0; i < session.messages.length; i++) {
      const t = this.getMessageTokens(session.messages[i]);
      rawMessagesTokens += t;
      if (i >= compactedCount) {
        rawUncompactedMessagesTokens += t;
      }
    }

    const messagesTokens = Math.ceil(rawMessagesTokens * calibration);
    const uncompactedMessagesTokens = Math.ceil(rawUncompactedMessagesTokens * calibration);
    const totalTokens = systemTokens + summaryTokens + uncompactedMessagesTokens;
    return {
      systemTokens,
      summaryTokens,
      messagesTokens,
      uncompactedMessagesTokens,
      totalTokens,
    };
  }

  /**
   * Check if the session should undergo compaction based on active (uncompacted) token budget and message count.
   */
  shouldCompact(
    session: SessionData,
    reservedSystemTokens = 0,
    systemOverride?: string
  ): boolean {
    const compactedCount = this.getCompactedCount(session);
    const uncompactedCount = session.messages.length - compactedCount;
    if (uncompactedCount <= this.keepRecentMessages) {
      return false;
    }
    const { totalTokens } = this.calculateSessionTokens(session, systemOverride);
    const extraTokens = Number.isFinite(reservedSystemTokens) ? Math.max(0, reservedSystemTokens) : 0;
    return totalTokens + extraTokens >= this.compactThresholdTokens;
  }

  /**
   * Build the prompt context for an upcoming provider chat request.
   * Triggers incremental compaction if threshold is exceeded and autoCompact is enabled.
   */
  async buildContext(
    session: SessionData,
    provider: IProvider,
    options?: {
      signal?: AbortSignal;
      reservedSystemTokens?: number;
      systemOverride?: string;
    }
  ): Promise<{
    system?: string;
    messages: ChatMessage[];
    compacted: boolean;
  }> {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal);
    }

    const reservedSystemTokens =
      options?.reservedSystemTokens !== undefined && Number.isFinite(options.reservedSystemTokens)
        ? Math.max(0, options.reservedSystemTokens)
        : 0;
    const effectiveBaseSystem =
      options?.systemOverride !== undefined
        ? options.systemOverride
        : session.systemContext;

    let compacted = false;
    let compactedCount = this.getCompactedCount(session);

    if (
      this.autoCompact &&
      this.shouldCompact(session, reservedSystemTokens, options?.systemOverride)
    ) {
      let compactEnd = session.messages.length - this.keepRecentMessages;
      // Never split a single- or multi-round assistant tool-call / tool-result sequence
      while (
        compactEnd > compactedCount &&
        (session.messages[compactEnd]?.role === "tool" ||
          (session.messages[compactEnd]?.role === "assistant" &&
            Boolean(session.messages[compactEnd]?.toolCalls?.length) &&
            session.messages[compactEnd - 1]?.role === "tool"))
      ) {
        compactEnd--;
      }

      const olderMessages = session.messages.slice(compactedCount, compactEnd);

      if (olderMessages.length > 0) {
        if (options?.signal?.aborted) {
          throw createAbortError(options.signal);
        }

        const newSummary = await summarizeConversation(
          olderMessages,
          session.summary,
          provider,
          this.compactPrompt,
          {
            sessionId: session.sessionId,
            userId: session.userId,
            signal: options?.signal,
          }
        );

        session.summary = newSummary;
        session.compactedMessageCount = compactEnd;
        session.lastCompactedMessageId = session.messages[compactEnd - 1]?.id;
        compactedCount = compactEnd;
        compacted = true;
      }
    }

    // Build system prompt projection
    let systemProjection = effectiveBaseSystem;
    if (session.summary) {
      const summaryBlock = `[Previous Conversation Summary]\n${session.summary}`;
      systemProjection = systemProjection
        ? `${systemProjection}\n\n${summaryBlock}`
        : summaryBlock;
    }

    // Project all uncompacted messages (falls back to all messages if no summary exists)
    const rawCandidateMessages =
      compactedCount > 0 ? session.messages.slice(compactedCount) : session.messages;
    const candidateMessages =
      this.keepRecentImageMessages !== undefined
        ? pruneHistoricalImages(rawCandidateMessages, {
            keepRecentImageMessages: this.keepRecentImageMessages,
            placeholder: this.omittedImagePlaceholder,
          })
        : rawCandidateMessages;

    const calibration = this.getCalibrationFactor(this.getSessionCalibrationKey(session));
    const projectedMessages: ChatMessage[] = [];
    const systemTokens = systemProjection ? Math.ceil(this.tokenEstimator(systemProjection) * calibration) : 0;
    const scaledReservedTokens = Math.ceil(reservedSystemTokens * calibration);
    let availableTokenBudget = Math.max(
      0,
      this.maxContextTokens - systemTokens - scaledReservedTokens
    );

    // Fill candidate messages from newest backwards
    let startIdx = candidateMessages.length;
    for (let i = candidateMessages.length - 1; i >= 0; i--) {
      const msg = candidateMessages[i];
      const msgTokens = Math.ceil(this.getMessageTokens(msg) * calibration);
      if (availableTokenBudget - msgTokens >= 0 || projectedMessages.length === 0) {
        projectedMessages.unshift(toChatMessage(msg));
        availableTokenBudget -= msgTokens;
        startIdx = i;
      } else {
        break;
      }
    }

    // Never leave leading orphaned `role: "tool"` messages after budget truncation.
    // Pull back the owning `assistant(toolCalls)` group ONLY if it fits within `availableTokenBudget`;
    // otherwise drop the orphaned leading `role: "tool"` messages as a pair so we never exceed budget.
    if (projectedMessages.length > 0 && projectedMessages[0].role === "tool") {
      let groupStart = startIdx;
      let groupTokens = 0;
      while (groupStart > 0 && candidateMessages[groupStart - 1].role === "tool") {
        groupStart--;
        groupTokens += Math.ceil(this.getMessageTokens(candidateMessages[groupStart]) * calibration);
      }
      const hasOwningAssistant =
        groupStart > 0 &&
        candidateMessages[groupStart - 1].role === "assistant" &&
        Boolean(candidateMessages[groupStart - 1].toolCalls?.length);
      if (hasOwningAssistant) {
        groupStart--;
        groupTokens += Math.ceil(this.getMessageTokens(candidateMessages[groupStart]) * calibration);
      }

      if (hasOwningAssistant && groupTokens <= availableTokenBudget) {
        for (let j = startIdx - 1; j >= groupStart; j--) {
          projectedMessages.unshift(toChatMessage(candidateMessages[j]));
        }
        availableTokenBudget -= groupTokens;
        startIdx = groupStart;
      } else {
        while (projectedMessages.length > 0 && projectedMessages[0].role === "tool") {
          projectedMessages.shift();
        }
      }
    }

    return {
      system: systemProjection,
      messages: projectedMessages,
      compacted,
    };
  }
}
