import type { ChatMessage } from "../types/provider.js";
import type { MessageContentPart } from "../types/message.js";

export interface PruneHistoricalImagesOptions {
  /**
   * Number of most recent messages containing images whose image payloads are preserved verbatim.
   * Older image parts are replaced with text placeholders.
   * Set to `0` to omit all images.
   */
  keepRecentImageMessages: number;
  /**
   * Placeholder text replacing omitted image parts (default: `"[image omitted from earlier turn]"`).
   */
  placeholder?: string;
}

const DEFAULT_IMAGE_PLACEHOLDER = "[image omitted from earlier turn]";

function isImagePart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const obj = part as Record<string, unknown>;
  return (
    obj.type === "image_url" ||
    "image_url" in obj ||
    obj.type === "image" ||
    "inlineData" in obj
  );
}

/**
 * Returns a projected copy of `messages` with image parts older than the most recent
 * `keepRecentImageMessages` image-bearing messages replaced by lightweight text placeholders.
 * Never mutates the input array or persisted session messages.
 */
export function pruneHistoricalImages<T extends Pick<ChatMessage, "content">>(
  messages: T[],
  options: PruneHistoricalImagesOptions
): T[] {
  const keepCount = Math.max(0, Math.floor(options.keepRecentImageMessages));
  const placeholder = options.placeholder ?? DEFAULT_IMAGE_PLACEHOLDER;

  // Identify indices of messages containing at least one image part
  const imageMsgIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i].content;
    if (Array.isArray(content) && content.some(isImagePart)) {
      imageMsgIndices.push(i);
    }
  }

  if (imageMsgIndices.length <= keepCount) {
    return messages;
  }

  const pruneIndices = new Set(
    keepCount === 0
      ? imageMsgIndices
      : imageMsgIndices.slice(0, imageMsgIndices.length - keepCount)
  );

  return messages.map((msg, idx) => {
    if (!pruneIndices.has(idx) || !Array.isArray(msg.content)) {
      return msg;
    }
    const nextParts: MessageContentPart[] = msg.content.map((part) =>
      isImagePart(part) ? { type: "text", text: placeholder } : part
    );
    return { ...msg, content: nextParts };
  });
}
