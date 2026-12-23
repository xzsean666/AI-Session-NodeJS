export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Raw JSON string arguments when returned unparsed by an upstream model. */
  rawArguments?: string;
  /** Error message when upstream `rawArguments` could not be parsed as valid JSON. */
  argumentsParseError?: string;
}

export interface TextContentPart {
  type: "text";
  text: string;
}

export interface ImageUrlContentPart {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "auto" | "low" | "high";
  };
}

export interface DocumentContentPart {
  type: "document";
  source: {
    /** Remote URL or base64 `data:` URI (optional when `data` is provided). */
    url?: string;
    /** Raw base64 payload (without `data:...;base64,` prefix). */
    data?: string;
    mimeType: string;
    filename?: string;
  };
}

export interface AudioContentPart {
  type: "audio";
  source: {
    /** Raw base64 audio bytes (or `data:` URI). */
    data: string;
    /** Audio container/codec format (e.g. `"wav"`, `"mp3"`). */
    format?: string;
    mimeType?: string;
  };
}

export type MessageContentPart =
  | TextContentPart
  | ImageUrlContentPart
  | DocumentContentPart
  | AudioContentPart
  | { type: string; [key: string]: unknown };

export type MessageContent = string | MessageContentPart[];

export interface MessageLike {
  role: MessageRole;
  content: MessageContent;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

/**
 * Projects a persisted `Message` or message-like object into a protocol-safe
 * chat message without dropping `toolCalls`, `toolCallId`, or `name`.
 */
export function toChatMessage(
  msg: MessageLike,
  options?: { cloneContent?: boolean }
): MessageLike {
  const projected: MessageLike = {
    role: msg.role,
    content:
      options?.cloneContent && Array.isArray(msg.content)
        ? structuredClone(msg.content)
        : msg.content,
  };
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    projected.toolCalls = options?.cloneContent ? structuredClone(msg.toolCalls) : msg.toolCalls;
  }
  if (msg.toolCallId !== undefined) {
    projected.toolCallId = msg.toolCallId;
  }
  if (msg.name !== undefined) {
    projected.name = msg.name;
  }
  return projected;
}

export interface Message {
  id: string;
  role: MessageRole;
  content: MessageContent;
  /** Optional tool calls requested by the assistant in this message. */
  toolCalls?: ToolCall[];
  /** For `role: "tool"` messages, correlates the result with the originating `ToolCall.id`. */
  toolCallId?: string;
  /** Optional tool or participant name. */
  name?: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export type MessageInput =
  | string
  | {
      role?: MessageRole;
      content: MessageContent;
      toolCalls?: ToolCall[];
      toolCallId?: string;
      name?: string;
      metadata?: Record<string, unknown>;
    };

/**
 * Helper to safely extract textual content from string, array of parts, or structured objects.
 */
export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if ("text" in part && typeof (part as { text?: unknown }).text === "string") {
            return (part as { text: string }).text;
          }
        }
        return "";
      })
      .filter((t) => t.length > 0)
      .join(" ");
  }
  if (
    content &&
    typeof content === "object" &&
    "text" in content &&
    typeof (content as { text?: unknown }).text === "string"
  ) {
    return (content as { text: string }).text;
  }
  return content ? String(content) : "";
}
