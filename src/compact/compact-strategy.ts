import type { IProvider } from "../provider/provider.js";
import type { ReasoningSetting } from "../types/provider.js";
import { type Message, extractTextFromContent } from "../types/message.js";
import { CompactError } from "../types/errors.js";

export interface SummarizeConversationOptions {
  /** Session ID forwarded to providers (keeps compaction pinned to the session's node). */
  sessionId?: string;
  /** User ID forwarded to providers for telemetry and routing. */
  userId?: string;
  /** Optional abort signal to cancel compaction requests. */
  signal?: AbortSignal;
  /** Reasoning mode for summarization. Defaults to `false` to avoid burning thinking tokens. */
  reasoning?: ReasoningSetting;
}

export const DEFAULT_COMPACT_PROMPT =
  "You are an expert conversation summarizer. Summarize the key facts, decisions, user preferences, context, and current task state from the conversation turns below. Be concise, objective, and dense with information. Do not invent details.";

/**
 * Executes conversation summarization using a unified AI Provider.
 */
export async function summarizeConversation(
  olderMessages: Message[],
  previousSummary: string | undefined,
  provider: IProvider,
  customPrompt = DEFAULT_COMPACT_PROMPT,
  options?: SummarizeConversationOptions
): Promise<string> {
  if (!olderMessages || olderMessages.length === 0) {
    return previousSummary ?? "";
  }

  const conversationText = olderMessages
    .map((m) => {
      const text = extractTextFromContent(m.content);
      if (m.role === "tool") {
        const label = m.name || m.toolCallId || "tool";
        return `TOOL (${label}): ${text}`;
      }
      if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        const calls = m.toolCalls
          .map((tc) => `${tc.name}(${tc.rawArguments ?? JSON.stringify(tc.arguments ?? {})})`)
          .join(", ");
        return text ? `ASSISTANT: ${text} [tool_calls: ${calls}]` : `ASSISTANT: [tool_calls: ${calls}]`;
      }
      return `${m.role.toUpperCase()}: ${text}`;
    })
    .join("\n\n");

  const promptContent = previousSummary
    ? `[PREVIOUS SUMMARY]\n${previousSummary}\n\n[NEW CONVERSATION TURNS TO COMPACT]\n${conversationText}\n\nPlease generate a unified, updated summary combining the previous summary and the new conversation turns.`
    : `[CONVERSATION TURNS TO COMPACT]\n${conversationText}\n\nPlease provide a concise summary of the conversation turns above.`;

  try {
    const response = await provider.chat({
      system: customPrompt,
      messages: [{ role: "user", content: promptContent }],
      temperature: 0.2,
      sessionId: options?.sessionId,
      userId: options?.userId,
      signal: options?.signal,
      reasoning: options?.reasoning ?? false,
    });

    if (!response.content || response.content.trim().length === 0) {
      throw new CompactError("Provider returned empty summary during compaction");
    }

    return response.content.trim();
  } catch (err: unknown) {
    if (err instanceof CompactError) {
      throw err;
    }
    throw new CompactError(
      `Failed to compact conversation context: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
}
