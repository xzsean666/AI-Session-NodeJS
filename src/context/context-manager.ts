import type { IProvider } from "../provider/provider.js";
import type { SessionData } from "../types/session.js";
import type { ChatMessage } from "../types/provider.js";
import type { SessionContextBuilder } from "../session/session.js";
import { toChatMessage } from "../types/message.js";
import {
  defaultTokenEstimator,
  estimateMessageTokens,
  type TokenEstimatorFn,
} from "./token-estimator.js";
import { summarizeConversation } from "../compact/compact-strategy.js";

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
  private readonly tokenEstimator: TokenEstimatorFn;
  private readonly compactPrompt?: string;
  private readonly messageTokensCache = new WeakMap<object, number>();

  constructor(options: ContextManagerOptions = {}) {
    this.maxContextTokens = options.maxContextTokens ?? 4096;
    this.keepRecentMessages = Math.max(2, options.keepRecentMessages ?? 4);
    this.autoCompact = options.autoCompact ?? true;
    this.tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
    this.compactPrompt = options.compactPrompt;

    if (options.compactThresholdTokens !== undefined) {
      this.compactThresholdTokens = options.compactThresholdTokens;
    } else {
      const ratio = options.compactThresholdRatio ?? 0.75;
      this.compactThresholdTokens = Math.floor(this.maxContextTokens * ratio);
    }
  }

  private getMessageTokens(msg: { role: string; content: any }): number {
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
  calculateSessionTokens(session: SessionData): {
    systemTokens: number;
    summaryTokens: number;
    messagesTokens: number;
    uncompactedMessagesTokens: number;
    totalTokens: number;
  } {
    const systemTokens = session.systemContext
      ? this.tokenEstimator(session.systemContext)
      : 0;

    const summaryTokens = session.summary
      ? this.tokenEstimator(session.summary) + 10 // extra overhead for summary framing
      : 0;

    const compactedCount = this.getCompactedCount(session);
    let messagesTokens = 0;
    let uncompactedMessagesTokens = 0;
    for (let i = 0; i < session.messages.length; i++) {
      const t = this.getMessageTokens(session.messages[i]);
      messagesTokens += t;
      if (i >= compactedCount) {
        uncompactedMessagesTokens += t;
      }
    }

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
  shouldCompact(session: SessionData): boolean {
    const compactedCount = this.getCompactedCount(session);
    const uncompactedCount = session.messages.length - compactedCount;
    if (uncompactedCount <= this.keepRecentMessages) {
      return false;
    }
    const { totalTokens } = this.calculateSessionTokens(session);
    return totalTokens >= this.compactThresholdTokens;
  }

  /**
   * Build the prompt context for an upcoming provider chat request.
   * Triggers incremental compaction if threshold is exceeded and autoCompact is enabled.
   */
  async buildContext(
    session: SessionData,
    provider: IProvider
  ): Promise<{
    system?: string;
    messages: ChatMessage[];
    compacted: boolean;
  }> {
    let compacted = false;
    let compactedCount = this.getCompactedCount(session);

    if (this.autoCompact && this.shouldCompact(session)) {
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
        const newSummary = await summarizeConversation(
          olderMessages,
          session.summary,
          provider,
          this.compactPrompt,
          {
            sessionId: session.sessionId,
            userId: session.userId,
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
    let systemProjection = session.systemContext;
    if (session.summary) {
      const summaryBlock = `[Previous Conversation Summary]\n${session.summary}`;
      systemProjection = systemProjection
        ? `${systemProjection}\n\n${summaryBlock}`
        : summaryBlock;
    }

    // Project all uncompacted messages (falls back to all messages if no summary exists)
    const candidateMessages =
      compactedCount > 0 ? session.messages.slice(compactedCount) : session.messages;

    const projectedMessages: ChatMessage[] = [];
    const systemTokens = systemProjection ? this.tokenEstimator(systemProjection) : 0;
    let availableTokenBudget = this.maxContextTokens - systemTokens;

    // Fill candidate messages from newest backwards
    let startIdx = candidateMessages.length;
    for (let i = candidateMessages.length - 1; i >= 0; i--) {
      const msg = candidateMessages[i];
      const msgTokens = this.getMessageTokens(msg);
      if (availableTokenBudget - msgTokens >= 0 || projectedMessages.length === 0) {
        projectedMessages.unshift(toChatMessage(msg));
        availableTokenBudget -= msgTokens;
        startIdx = i;
      } else {
        break;
      }
    }

    // Never leave leading orphaned `role: "tool"` messages after budget truncation;
    // pull back to the owning `assistant(toolCalls)` message when present in candidateMessages.
    while (projectedMessages.length > 0 && projectedMessages[0].role === "tool" && startIdx > 0) {
      startIdx--;
      projectedMessages.unshift(toChatMessage(candidateMessages[startIdx]));
    }
    // If candidateMessages itself began with an orphaned `role: "tool"`, drop it so providers won't reject with 400.
    while (projectedMessages.length > 0 && projectedMessages[0].role === "tool") {
      projectedMessages.shift();
    }

    return {
      system: systemProjection,
      messages: projectedMessages,
      compacted,
    };
  }
}
