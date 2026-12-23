export type TokenEstimatorFn = (text: string) => number;

/**
 * Standard token estimator function using heuristic character and word analysis.
 * Handles both Latin/ASCII (approx 4 characters per token) and CJK characters (approx 1 token per character).
 */
export function defaultTokenEstimator(text: string): number {
  if (!text || text.length === 0) {
    return 0;
  }

  // Single-pass O(N) scan: CJK Unified Ideographs \u4e00-\u9fff, Extension A \u3400-\u4dbf,
  // Hiragana/Katakana \u3040-\u30ff, Hangul \uac00-\ud7af. Zero heap allocations.
  let cjkCount = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount++;
    }
  }

  const nonCjkTokens = Math.ceil((len - cjkCount) / 4);
  const total = cjkCount + nonCjkTokens;
  return total > 0 ? total : 1;
}

/**
 * Estimates tokens for a single chat message including protocol frame overhead.
 */
export function estimateMessageTokens(
  message: {
    role: string;
    content: string | unknown;
    toolCalls?: Array<{ name?: string; arguments?: unknown; rawArguments?: string }>;
    toolCallId?: string;
    name?: string;
  },
  estimator: TokenEstimatorFn = defaultTokenEstimator
): number {
  let contentTokens = 0;
  if (typeof message.content === "string") {
    contentTokens = estimator(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === "string") {
        contentTokens += estimator(part);
      } else if (part && typeof part === "object") {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === "string") {
          contentTokens += estimator(obj.text);
        } else if (
          "image_url" in obj ||
          obj.type === "image" ||
          obj.type === "document" ||
          obj.type === "audio" ||
          "inlineData" in obj
        ) {
          contentTokens += 500;
        }
      }
    }
  } else if (message.content !== null && message.content !== undefined) {
    if (typeof message.content === "object") {
      try {
        contentTokens = estimator(JSON.stringify(message.content));
      } catch {
        contentTokens = estimator(String(message.content));
      }
    } else {
      contentTokens = estimator(String(message.content));
    }
  }

  if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
    for (const tc of message.toolCalls) {
      if (tc.name) contentTokens += estimator(tc.name);
      let argsStr: string;
      if (typeof tc.rawArguments === "string") {
        argsStr = tc.rawArguments;
      } else {
        try {
          argsStr = JSON.stringify(tc.arguments ?? {});
        } catch {
          argsStr = String(tc.arguments ?? "");
        }
      }
      contentTokens += estimator(argsStr) + 6;
    }
  }

  if (message.toolCallId) {
    contentTokens += estimator(message.toolCallId) + 2;
  }
  if (message.name) {
    contentTokens += estimator(message.name) + 1;
  }

  const roleTokens = estimator(message.role || "");
  // Standard 4-token framing overhead per message (similar to OpenAI/Claude message formatting)
  return contentTokens + roleTokens + 4;
}
